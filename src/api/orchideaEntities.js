import { paymentTable } from './secureOrchideaPayments'
import { supabase } from './supabase'
import { orchideaSupabase } from './orchideaSupabase'
import { fetchTesserati, updateTesserato } from './tesserati'
import { summarizeMonthlyTuitionPayments } from '../lib/paymentLedger'
import { enrollmentIsActiveForMonth, monthStartDate, resolveEnrollmentPricing } from '../lib/packagePricing'

function text(value) {
  return String(value ?? '').trim()
}

function lower(value) {
  return text(value).toLowerCase()
}

function isMissingTableError(error) {
  const msg = `${error?.code || ''} ${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return msg.includes('could not find the table') || msg.includes('schema cache') || (msg.includes('relation') && msg.includes('does not exist'))
}


function isPermissionError(error) {
  const msg = `${error?.code || ''} ${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return (
    msg.includes('permission denied') ||
    msg.includes('row-level security') ||
    msg.includes('rls') ||
    msg.includes('not authorized') ||
    msg.includes('unauthorized') ||
    msg.includes('jwt')
  )
}

function parseRpcJsonArray(data) {
  if (!data) return []
  if (Array.isArray(data)) return data
  if (typeof data === 'string') {
    try {
      const parsed = JSON.parse(data)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return Array.isArray(data?.items) ? data.items : []
}

async function rpcJsonArray(functionName, args = {}) {
  const { data, error } = await orchideaSupabase.rpc(functionName, args)
  if (error) throw error
  return parseRpcJsonArray(data)
}

function normalizeStudent(row = {}) {
  return {
    id: row.id,
    nome: row.nome || '',
    cognome: row.cognome || '',
    nomeCompleto: `${row.nome || ''} ${row.cognome || ''}`.trim(),
    nascita: row.nascita || row.data_nascita || null,
    sesso: row.sesso || row.genere || '',
    email: row.email || '',
    telefono: row.telefono || row.cellulare || '',
    cf: row.cf || row.cod_fiscale || '',
    numero_tessera: row.numero_tessera || row.codice_tessera || '',
    tessera_attiva: row.tessera_attiva !== false,
    is_corsista: row.is_corsista === true || row.is_corsista === 1 || row.is_corsista === '1' || String(row.is_corsista ?? '').trim().toLowerCase() === 'true',
    status: row.status || '',
    payment_status: row.payment_status || '',
    stagione: row.stagione || row.anno || '',
    auth_user_id: row.auth_user_id || null,
    created_at: row.created_at || null,
    raw: row,
  }
}

export async function fetchOrchideaStudents({ onlyCorsisti = false } = {}) {
  const rows = await fetchTesserati()
  const normalized = (rows || []).map(normalizeStudent)
  return onlyCorsisti ? normalized.filter((row) => row.is_corsista) : normalized
}

const COURSE_CATALOG_CACHE_TTL = 10 * 60_000
let courseCatalogCache = null
let courseCatalogExpiresAt = 0
let courseCatalogInFlight = null

export function invalidateOrchideaCourseCatalogCache() {
  courseCatalogCache = null
  courseCatalogExpiresAt = 0
  courseCatalogInFlight = null
}

export async function fetchOrchideaCourseCatalog() {
  const now = Date.now()
  if (courseCatalogCache && now < courseCatalogExpiresAt) return courseCatalogCache
  if (courseCatalogInFlight) return courseCatalogInFlight

  courseCatalogInFlight = (async () => {
    const select = 'id,nome,disciplina,livello,giorno_settimana,ora_inizio,ora_fine,prezzo_mensile,sala,attivo,colore,descrizione'
    const direct = await orchideaSupabase
      .from('corsi')
      .select(select)
      .order('attivo', { ascending: false })
      .order('nome', { ascending: true })

    let rows
    if (!direct.error) {
      rows = (direct.data || []).map(normalizeCourse)
    } else if (isPermissionError(direct.error) || isMissingTableError(direct.error)) {
      const rpcRows = await rpcJsonArray('nova_corsi_list')
      rows = rpcRows.map(normalizeCourse)
    } else {
      throw new Error(direct.error.message || 'Errore caricamento catalogo corsi')
    }

    courseCatalogCache = rows
    courseCatalogExpiresAt = Date.now() + COURSE_CATALOG_CACHE_TTL
    return rows
  })()

  try {
    return await courseCatalogInFlight
  } finally {
    courseCatalogInFlight = null
  }
}

function normalizeCourse(row = {}) {
  const participantRows = row.iscrizioni_corsi || row.iscrizioni || row.partecipanti || []
  const teachers = Array.isArray(row.teachers) ? row.teachers : []
  const teacherNames = teachers.map((teacher) => teacher.full_name).filter(Boolean)
  const legacyTeacher = row.insegnante || row.teacher_name || ''
  return {
    id: row.id,
    nome: row.nome || row.name || row.titolo || 'Corso senza nome',
    disciplina: row.disciplina || row.tipo || '',
    livello: row.livello || '',
    giorno_settimana: row.giorno_settimana || row.giorno || '',
    ora_inizio: row.ora_inizio || row.start_time || '',
    ora_fine: row.ora_fine || row.end_time || '',
    prezzo_mensile: row.prezzo_mensile ?? row.tariffa_mensile ?? row.prezzo ?? null,
    sala: row.sala || '',
    insegnante: teacherNames.join(', ') || legacyTeacher,
    teachers,
    teacher_names: teacherNames,
    attivo: row.attivo ?? row.is_active ?? true,
    descrizione: row.descrizione || row.description || '',
    colore: row.colore || row.color || '#6d5dfc',
    iscrizioni_corsi: participantRows,
    participants_count: Array.isArray(participantRows) ? participantRows.length : Number(row.participants_count || 0),
    raw: row,
  }
}

function courseLegacyTeachers(row = {}) {
  const raw = text(row.insegnante || row.teacher_name || '')
  if (!raw) return []
  return raw
    .split(/,|&|\//)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((name) => normalizeTeacher({ id: `legacy:${lower(name)}`, full_name: name }, 'legacy'))
}

async function enrichCoursesWithTeacherAssignments(courses = []) {
  if (!courses.length) return []

  const byCourse = new Map(courses.map((course) => [String(course.id), []]))

  const { data, error } = await orchideaSupabase
    .from('insegnanti_corsi')
    .select(`
      *,
      insegnanti (*)
    `)
    .limit(10000)

  if (!error) {
    ;(data || []).forEach((row) => {
      const teacher = row.insegnanti ? normalizeTeacher(row.insegnanti, 'insegnanti') : null
      if (!teacher) return
      teacher.course_assignment_id = row.id || null
      teacher.course_percentage_compensation = row.percentuale_compenso ?? null
      const key = String(row.corso_id)
      byCourse.set(key, [...(byCourse.get(key) || []), teacher])
    })
  }

  return courses.map((course) => {
    const assigned = byCourse.get(String(course.id)) || []
    const legacy = courseLegacyTeachers(course.raw || course)
    const merged = []
    const seen = new Set()
    for (const teacher of [...assigned, ...legacy]) {
      const key = lower(teacher.full_name || teacher.id)
      if (!key || seen.has(key)) continue
      seen.add(key)
      merged.push(teacher)
    }
    return normalizeCourse({ ...course.raw, ...course, teachers: merged, insegnante: merged.map((item) => item.full_name).join(', ') || course.insegnante })
  })
}

export async function fetchOrchideaCourses() {
  const withParticipants = await orchideaSupabase
    .from('corsi')
    .select(`
      *,
      iscrizioni_corsi (
        id,
        stato,
        tesseramento_id,
        tariffa_mensile,
        tipo_pagamento,
        data_iscrizione,
        data_inizio,
        data_fine,
        rinnovo_attivo,
        created_at,
        tesseramenti (id, nome, cognome, email, telefono, cf, numero_tessera, tessera_attiva, is_corsista)
      )
    `)
    .order('attivo', { ascending: false })
    .order('nome', { ascending: true })

  if (!withParticipants.error) {
    return enrichCoursesWithTeacherAssignments((withParticipants.data || []).map(normalizeCourse))
  }

  if (isPermissionError(withParticipants.error)) {
    const rows = await rpcJsonArray('nova_corsi_list')
    return enrichCoursesWithTeacherAssignments(rows.map(normalizeCourse))
  }

  if (!isMissingTableError(withParticipants.error)) {
    console.warn('fetchOrchideaCourses with participants:', withParticipants.error)
  }

  const basic = await orchideaSupabase
    .from('corsi')
    .select('*')
    .order('nome', { ascending: true })

  if (basic.error) {
    if (isPermissionError(basic.error) || isMissingTableError(basic.error)) {
      const rows = await rpcJsonArray('nova_corsi_list')
      return enrichCoursesWithTeacherAssignments(rows.map(normalizeCourse))
    }
    throw new Error(basic.error.message || 'Errore caricamento corsi Orchidea')
  }
  return enrichCoursesWithTeacherAssignments((basic.data || []).map(normalizeCourse))
}

export async function fetchCourseParticipants(courseId) {
  if (!courseId) return []

  const res = await orchideaSupabase
    .from('iscrizioni_corsi')
    .select(`
      id,
      stato,
      note,
      tesseramento_id,
      corso_id,
      data_iscrizione,
      tariffa_mensile,
      tipo_pagamento,
      data_inizio,
      data_fine,
      rinnovo_attivo,
      tesseramenti (id, nome, cognome, email, telefono, cf, numero_tessera, tessera_attiva, is_corsista)
    `)
    .eq('corso_id', courseId)
    .order('created_at', { ascending: false })

  if (res.error) {
    if (isPermissionError(res.error)) {
      const rows = await rpcJsonArray('nova_corso_partecipanti', { p_corso_id: courseId })
      return rows.map((row) => ({
        ...row,
        student: normalizeStudent(row.tesseramenti || row.student || {}),
      }))
    }
    if (isMissingTableError(res.error)) return []
    throw new Error(res.error.message || 'Errore caricamento partecipanti')
  }

  return (res.data || []).map((row) => ({
    ...row,
    student: normalizeStudent(row.tesseramenti || {}),
  }))
}

function cleanCoursePayload(payload = {}, { includeUpdatedAt = false } = {}) {
  const rawPrice = payload.prezzo_mensile
  const numericPrice = rawPrice === '' || rawPrice === null || rawPrice === undefined
    ? null
    : Number(rawPrice)

  const clean = {
    nome: payload.nome?.trim() || null,
    disciplina: payload.disciplina?.trim() || null,
    livello: payload.livello?.trim() || null,
    giorno_settimana: payload.giorno_settimana?.trim() || null,
    ora_inizio: payload.ora_inizio || null,
    ora_fine: payload.ora_fine || null,
    prezzo_mensile: Number.isFinite(numericPrice) ? Math.max(0, numericPrice) : null,
    sala: payload.sala?.trim() || null,
    insegnante: payload.insegnante?.trim() || null,
    descrizione: payload.descrizione?.trim() || null,
    attivo: payload.attivo !== false,
    colore: payload.colore || '#6d5dfc',
  }

  if (includeUpdatedAt) clean.updated_at = new Date().toISOString()
  return clean
}

function normalizeRpcCourse(data) {
  if (Array.isArray(data)) return normalizeCourse(data[0] || {})
  if (typeof data === 'string') {
    try {
      return normalizeCourse(JSON.parse(data))
    } catch {
      return normalizeCourse({})
    }
  }
  return normalizeCourse(data || {})
}

export async function createOrchideaCourse(payload) {
  invalidateOrchideaCourseCatalogCache()
  const clean = cleanCoursePayload(payload)
  if (!clean.nome) throw new Error('Il nome del corso è obbligatorio.')

  const { data, error } = await orchideaSupabase
    .from('corsi')
    .insert(clean)
    .select('*')
    .single()

  if (error) {
    if (isPermissionError(error)) {
      const { data: rpcData, error: rpcError } = await orchideaSupabase.rpc('nova_create_corso', {
        p_payload: clean,
      })
      if (rpcError) {
        const message = `${rpcError.message || ''}`.toLowerCase()
        if (message.includes('nova_create_corso') && (message.includes('function') || message.includes('schema cache'))) {
          throw new Error('Creazione non autorizzata dal database. Esegui lo script update/nova_create_corso.sql su Supabase e riprova.')
        }
        throw new Error(rpcError.message || 'Errore creazione corso')
      }
      return normalizeRpcCourse(rpcData)
    }
    throw new Error(error.message || 'Errore creazione corso')
  }

  return normalizeCourse(data)
}

export async function updateOrchideaCourse(id, payload) {
  invalidateOrchideaCourseCatalogCache()
  const clean = cleanCoursePayload(payload, { includeUpdatedAt: true })

  const { data, error } = await orchideaSupabase
    .from('corsi')
    .update(clean)
    .eq('id', id)
    .select('*')
    .single()

  if (error) {
    if (isPermissionError(error)) {
      const { data: rpcData, error: rpcError } = await orchideaSupabase.rpc('nova_update_corso', {
        p_id: id,
        p_payload: clean,
      })
      if (rpcError) throw new Error(rpcError.message || 'Errore modifica corso')
      return normalizeRpcCourse(rpcData)
    }
    throw new Error(error.message || 'Errore modifica corso')
  }
  return normalizeCourse(data)
}

function isCourseDependencyError(error) {
  const msg = `${error?.code || ''} ${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return (
    msg.includes('foreign key') ||
    msg.includes('violates foreign key constraint') ||
    msg.includes('still referenced') ||
    msg.includes('iscrizioni_corsi') ||
    msg.includes('insegnanti_corsi')
  )
}

export async function deleteOrchideaCourse(id) {
  invalidateOrchideaCourseCatalogCache()
  if (!id) throw new Error('Corso non selezionato.')

  const { data: deletedRows, error } = await orchideaSupabase
    .from('corsi')
    .delete()
    .eq('id', id)
    .select('id')

  if (!error && Array.isArray(deletedRows) && deletedRows.length > 0) return true

  if (!error || isPermissionError(error)) {
    const { data: rpcData, error: rpcError } = await orchideaSupabase.rpc('nova_delete_corso', {
      p_id: String(id),
    })

    if (!rpcError) return rpcData ?? true

    const message = `${rpcError.message || ''}`.toLowerCase()
    if (message.includes('nova_delete_corso') && (message.includes('function') || message.includes('schema cache'))) {
      throw new Error('Eliminazione non autorizzata dal database. Esegui lo script update/nova_delete_corso.sql su Supabase e riprova.')
    }
    if (isCourseDependencyError(rpcError)) {
      throw new Error('Il corso ha iscrizioni o dati collegati e non può essere eliminato. Disattivalo dalla modifica oppure rimuovi prima le associazioni.')
    }
    throw new Error(rpcError.message || 'Errore eliminazione corso')
  }

  if (isCourseDependencyError(error)) {
    throw new Error('Il corso ha iscrizioni o dati collegati e non può essere eliminato. Disattivalo dalla modifica oppure rimuovi prima le associazioni.')
  }

  throw new Error(error.message || 'Errore eliminazione corso')
}

export async function assignCourseToTeacher({ courseId, teacherId, teacherName }) {
  if (!courseId) throw new Error('Seleziona un corso.')
  const cleanTeacher = text(teacherName)
  if (!teacherId && !cleanTeacher) throw new Error('Insegnante non valido.')

  const insertRes = await orchideaSupabase
    .from('insegnanti_corsi')
    .upsert({
      corso_id: courseId,
      insegnante_id: teacherId,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'insegnante_id,corso_id' })
    .select('*')
    .single()

  if (!insertRes.error) {
    return insertRes.data
  }

  if (!isPermissionError(insertRes.error) && !isMissingTableError(insertRes.error)) {
    throw new Error(insertRes.error.message || 'Errore assegnazione corso insegnante')
  }

  const { data: course, error: courseError } = await orchideaSupabase
    .from('corsi')
    .select('id, insegnante')
    .eq('id', courseId)
    .single()

  if (courseError) throw new Error(courseError.message || 'Errore lettura corso')

  const current = courseLegacyTeachers(course || {})
  const names = new Set(current.map((item) => item.full_name))
  if (cleanTeacher) names.add(cleanTeacher)

  const { data, error } = await orchideaSupabase
    .from('corsi')
    .update({ insegnante: [...names].join(', '), updated_at: new Date().toISOString() })
    .eq('id', courseId)
    .select('*')
    .single()

  if (error) throw new Error(error.message || 'Errore assegnazione corso insegnante')
  return normalizeCourse(data)
}

export async function updateCourseTeacherPercentage({ courseId, teacherId, percentage }) {
  if (!courseId || !teacherId) throw new Error('Corso o insegnante non valido.')

  const raw = percentage === '' || percentage === null || percentage === undefined ? null : Number(percentage)
  if (raw !== null && (!Number.isFinite(raw) || raw < 0 || raw > 100)) {
    throw new Error('La percentuale deve essere compresa tra 0 e 100.')
  }

  const { data, error } = await orchideaSupabase
    .from('insegnanti_corsi')
    .update({
      percentuale_compenso: raw,
      updated_at: new Date().toISOString(),
    })
    .eq('corso_id', courseId)
    .eq('insegnante_id', teacherId)
    .select('*')
    .single()

  if (error) {
    const message = `${error.code || ''} ${error.message || ''}`.toLowerCase()
    if (message.includes('percentuale_compenso') || message.includes('schema cache') || message.includes('column')) {
      throw new Error('Prima di impostare la percentuale per corso esegui lo script update/teacher_course_percentage.sql su Supabase.')
    }
    throw new Error(error.message || 'Errore salvataggio percentuale del corso')
  }

  return data
}

export async function removeCourseTeacher({ courseId, teacherId, teacherName }) {
  if (!courseId) throw new Error('Seleziona un corso.')

  const deleteRes = teacherId
    ? await orchideaSupabase.from('insegnanti_corsi').delete().eq('corso_id', courseId).eq('insegnante_id', teacherId)
    : { error: { message: 'missing teacher id' } }

  if (!deleteRes.error) {
    return true
  }

  if (!isPermissionError(deleteRes.error) && !isMissingTableError(deleteRes.error)) {
    throw new Error(deleteRes.error.message || 'Errore rimozione corso insegnante')
  }

  const { data: course, error: courseError } = await orchideaSupabase
    .from('corsi')
    .select('id, insegnante')
    .eq('id', courseId)
    .single()

  if (courseError) throw new Error(courseError.message || 'Errore lettura corso')
  const remaining = courseLegacyTeachers(course || {}).map((item) => item.full_name).filter((name) => lower(name) !== lower(teacherName))

  const { data, error } = await orchideaSupabase
    .from('corsi')
    .update({ insegnante: remaining.join(', '), updated_at: new Date().toISOString() })
    .eq('id', courseId)
    .select('*')
    .single()

  if (error) throw new Error(error.message || 'Errore rimozione corso insegnante')
  return normalizeCourse(data)
}

async function fetchPackagePricingHistoryForStudent(studentId) {
  if (!studentId) return []

  const { data, error } = await orchideaSupabase
    .from('nova_package_pricing_history')
    .select('*')
    .eq('tesseramento_id', String(studentId))
    .order('effective_from', { ascending: true })
    .limit(5000)

  if (error) {
    if (isMissingTableError(error)) return []
    throw new Error(error.message || 'Errore caricamento storico prezzi pacchetto.')
  }

  return data || []
}

async function upsertPackagePricingVersionViaBridge(payload) {
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
  if (sessionError || !sessionData?.session?.access_token) {
    throw new Error('Sessione Nova non disponibile. Accedi di nuovo e riprova.')
  }

  const response = await fetch('/api/orchidea-pricing-history', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${sessionData.session.access_token}`,
    },
    body: JSON.stringify(payload),
  })

  let body = {}
  try {
    body = await response.json()
  } catch {
    body = {}
  }

  if (!response.ok) throw new Error(body.error || 'Errore salvataggio storico prezzo pacchetto.')
  return body.item || null
}

async function upsertPackagePricingVersion({ enrollmentId, studentId, courseId, effectiveFrom, studentQuota, packageName, packageTotal, note, required = true }) {
  const payload = {
    enrollment_id: String(enrollmentId),
    tesseramento_id: String(studentId),
    corso_id: courseId ? String(courseId) : null,
    effective_from: String(effectiveFrom).slice(0, 10),
    quota_allievo_mensile: Math.max(0, Number(studentQuota || 0)),
    pacchetto_nome: packageName?.trim?.() || null,
    pacchetto_totale_mensile: packageTotal === '' || packageTotal === null || packageTotal === undefined
      ? null
      : Math.max(0, Number(packageTotal || 0)),
    note_pacchetto: note?.trim?.() || null,
    updated_at: new Date().toISOString(),
  }

  const { data, error } = await orchideaSupabase
    .from('nova_package_pricing_history')
    .upsert(payload, { onConflict: 'enrollment_id,effective_from' })
    .select('*')
    .single()

  if (!error) return data

  if (isPermissionError(error)) {
    try {
      return await upsertPackagePricingVersionViaBridge(payload)
    } catch (bridgeError) {
      if (!required) {
        console.warn('Storico prezzo non salvato durante assegnazione corso:', bridgeError)
        return null
      }
      throw bridgeError
    }
  }

  if (isMissingTableError(error)) {
    if (!required) return null
    throw new Error('Manca lo storico prezzi mensile. Esegui package_pricing_history.sql nel database Orchidea Allievi prima di salvare il pacchetto.')
  }

  if (!required) {
    console.warn('Storico prezzo non salvato durante assegnazione corso:', error)
    return null
  }
  throw new Error(error.message || 'Errore salvataggio storico prezzo pacchetto.')
}


/** Rimozione del ruolo corsista con cessazione atomica di tutti i corsi
 * dal mese scelto. L'anagrafica, le quote già riscosse e lo storico restano. */
export async function ceaseStudentCoursesForMonth({ studentId, month }) {
  if (!studentId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) {
    throw new Error('Seleziona un corsista e un mese di cessazione valido.')
  }
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
  const token = sessionData?.session?.access_token
  if (sessionError || !token) throw new Error('Sessione Nova scaduta: accedi nuovamente.')
  const response = await fetch('/api/orchidea-payments-read', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ operation: 'student-cessation', studentId, month }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data.ok !== true) {
    throw new Error(data.error || 'Impossibile terminare i corsi e il ruolo corsista.')
  }
  return data.result || {}
}

async function manageCourseMonthViaNova({ studentId, month, mode, courseId = null, courseIds = null, monthlyPrice = null, untilMonth = null }) {
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
  const token = sessionData?.session?.access_token
  if (sessionError || !token) throw new Error('Sessione Nova scaduta: accedi nuovamente.')
  const response = await fetch('/api/orchidea-payments-read', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      operation: 'student-course-months',
      mode,
      studentId,
      month,
      ...(courseId ? { courseId } : {}),
      ...(courseIds ? { courseIds } : {}),
      ...(untilMonth ? { untilMonth } : {}),
      ...(monthlyPrice !== null ? { monthlyPrice } : {}),
    }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data.ok !== true) {
    throw new Error(data.error || 'Impossibile aggiornare le iscrizioni dal mese selezionato.')
  }
  return data.result || {}
}

/** Cambia in modo atomico i corsi a partire dal mese indicato. Nessuna modifica
 * ai mesi precedenti, anche quando si aggiunge o si elimina retroattivamente. */
export async function saveStudentCoursesForMonth({ studentId, month, courseIds = [], untilMonth = null }) {
  if (!studentId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) {
    throw new Error('Seleziona un allievo e un mese validi.')
  }
  if (!Array.isArray(courseIds)) throw new Error('Selezione corsi non valida.')
  return manageCourseMonthViaNova({ studentId, month, mode: 'replace', courseIds, untilMonth })
}

export async function addCourseParticipant({ courseId, studentId, tariffaMensile = null, effectiveMonth = null }) {
  if (!courseId || !studentId) throw new Error('Seleziona corso e allievo.')
  const month = effectiveMonth || new Date().toISOString().slice(0, 7)
  const cleanQuota = tariffaMensile === '' || tariffaMensile === null ? null : Number(tariffaMensile || 0)
  const result = await manageCourseMonthViaNova({
    studentId,
    courseId,
    month,
    mode: 'add',
    monthlyPrice: cleanQuota,
  })
  // Lo storico del prezzo è separato dagli intervalli di iscrizione.
  // Non creiamo versioni nuove se la selezione era già attiva.
  if (effectiveMonth && cleanQuota !== null && result.id && result.changed && !result.reused) {
    await upsertPackagePricingVersion({
      enrollmentId: result.id,
      studentId,
      courseId,
      effectiveFrom: monthStartDate(effectiveMonth),
      studentQuota: cleanQuota,
      packageName: null,
      packageTotal: null,
      note: '',
      required: true,
    })
  }
  return {
    id: result.id || null,
    _nova_reused: result.reused === true,
    _nova_action: result.action || (result.changed ? 'aggiunta' : 'gia_attivo'),
  }
}

/** Rimuove un corso dal mese selezionato, senza cancellare i mesi precedenti. */
export async function removeCourseParticipantForMonth({ studentId, courseId, month }) {
  if (!studentId || !courseId) throw new Error('Allievo o corso non selezionato.')
  const chosenMonth = month || new Date().toISOString().slice(0, 7)
  return manageCourseMonthViaNova({ studentId, courseId, month: chosenMonth, mode: 'remove' })
}

export async function removeCourseParticipant(enrollmentId, { effectiveMonth = null } = {}) {
  if (!enrollmentId) return null

  // Dalla gestione pacchetti non cancelliamo la storia: il corso termina il
  // giorno precedente al mese selezionato. I mesi precedenti restano invariati.
  if (effectiveMonth) {
    const endDate = monthStartDate(effectiveMonth)
    const previousDay = new Date(`${endDate}T12:00:00`)
    previousDay.setDate(previousDay.getDate() - 1)
    const dataFine = previousDay.toISOString().slice(0, 10)

    const { data, error } = await orchideaSupabase
      .from('iscrizioni_corsi')
      .update({ data_fine: dataFine, updated_at: new Date().toISOString() })
      .eq('id', enrollmentId)
      .select('*')
      .single()

    if (error) throw new Error(error.message || 'Errore chiusura iscrizione corso')
    return data
  }

  const { error } = await orchideaSupabase
    .from('iscrizioni_corsi')
    .delete()
    .eq('id', enrollmentId)

  if (error) {
    if (isPermissionError(error) || isMissingTableError(error)) {
      const { data: rpcData, error: rpcError } = await orchideaSupabase.rpc('nova_rimuovi_iscrizione_corso', {
        p_iscrizione_id: enrollmentId,
      })
      if (rpcError) throw new Error(rpcError.message || 'Errore rimozione iscrizione')
      return rpcData
    }
    throw new Error(error.message || 'Errore rimozione iscrizione')
  }

  return true
}

export async function updateCourseEnrollmentPricing({ enrollmentId, payload = {} }) {
  if (!enrollmentId) throw new Error('Iscrizione corso non selezionata.')

  const clean = {
    quota_allievo_mensile: payload.quota_allievo_mensile === '' || payload.quota_allievo_mensile === null || payload.quota_allievo_mensile === undefined
      ? null
      : Math.max(0, Number(payload.quota_allievo_mensile || 0)),
    tariffa_mensile: payload.quota_allievo_mensile === '' || payload.quota_allievo_mensile === null || payload.quota_allievo_mensile === undefined
      ? null
      : Math.max(0, Number(payload.quota_allievo_mensile || 0)),
    quota_insegnante_mensile: payload.quota_insegnante_mensile === '' || payload.quota_insegnante_mensile === null || payload.quota_insegnante_mensile === undefined
      ? null
      : Math.max(0, Number(payload.quota_insegnante_mensile || 0)),
    percentuale_insegnante: payload.percentuale_insegnante === '' || payload.percentuale_insegnante === null || payload.percentuale_insegnante === undefined
      ? null
      : Math.max(0, Number(payload.percentuale_insegnante || 0)),
    pacchetto_nome: payload.pacchetto_nome?.trim?.() || null,
    pacchetto_totale_mensile: payload.pacchetto_totale_mensile === '' || payload.pacchetto_totale_mensile === null || payload.pacchetto_totale_mensile === undefined
      ? null
      : Number(payload.pacchetto_totale_mensile || 0),
    note_pacchetto: payload.note_pacchetto?.trim?.() || null,
    updated_at: new Date().toISOString(),
  }

  const { data, error } = await orchideaSupabase
    .from('iscrizioni_corsi')
    .update(clean)
    .eq('id', enrollmentId)
    .select('*')
    .single()

  if (error) {
    if (isPermissionError(error) || isMissingTableError(error)) {
      const { data: rpcData, error: rpcError } = await orchideaSupabase.rpc('nova_aggiorna_quota_iscrizione', {
        p_iscrizione_id: enrollmentId,
        p_quota_allievo: clean.quota_allievo_mensile,
        p_quota_insegnante: clean.quota_insegnante_mensile,
        p_percentuale_insegnante: clean.percentuale_insegnante,
        p_pacchetto_nome: clean.pacchetto_nome,
        p_pacchetto_totale: clean.pacchetto_totale_mensile,
        p_note: clean.note_pacchetto,
      })
      if (rpcError) throw new Error(rpcError.message || 'Errore aggiornamento quota iscrizione.')
      return rpcData
    }
    throw new Error(error.message || 'Errore aggiornamento quota iscrizione.')
  }

  return data
}

export async function saveStudentPackage({ studentId, effectiveMonth = '', packageName = 'Pacchetto mensile', packageTotal = null, note = '', rows = [] }) {
  if (!studentId) throw new Error('Allievo non selezionato.')
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Nessun corso da aggiornare.')

  const selectedMonth = effectiveMonth || new Date().toISOString().slice(0, 7)
  const effectiveFrom = monthStartDate(selectedMonth)
  const total = packageTotal === '' || packageTotal === null || packageTotal === undefined ? null : Math.max(0, Number(packageTotal || 0))
  const ids = rows.map((row) => row.id).filter(Boolean)

  // Prima di modificare le colonne legacy, salviamo una baseline se questa
  // iscrizione non ha ancora alcuna versione. È la garanzia che settembre resti
  // 60 € anche quando ottobre viene portato a 80 €.
  const [rawRes, history] = await Promise.all([
    orchideaSupabase.from('iscrizioni_corsi').select('*').in('id', ids),
    fetchPackagePricingHistoryForStudent(studentId),
  ])

  if (rawRes.error) throw new Error(rawRes.error.message || 'Errore lettura quote correnti.')
  const rawById = new Map((rawRes.data || []).map((item) => [String(item.id), item]))

  for (const row of rows) {
    const existingVersions = history.filter((item) => String(item.enrollment_id) === String(row.id))
    if (existingVersions.length === 0) {
      const raw = rawById.get(String(row.id)) || {}
      const baselineFrom = String(raw.data_inizio || raw.data_iscrizione || raw.created_at || effectiveFrom).slice(0, 10)
      await upsertPackagePricingVersion({
        enrollmentId: row.id,
        studentId,
        courseId: row.corso_id,
        effectiveFrom: baselineFrom,
        studentQuota: raw.quota_allievo_mensile ?? raw.tariffa_mensile ?? row.quota_allievo_mensile,
        packageName: raw.pacchetto_nome ?? packageName,
        packageTotal: raw.pacchetto_totale_mensile ?? total,
        note: raw.note_pacchetto ?? note,
      })
    }

    await upsertPackagePricingVersion({
      enrollmentId: row.id,
      studentId,
      courseId: row.corso_id,
      effectiveFrom,
      studentQuota: row.quota_allievo_mensile,
      packageName,
      packageTotal: total,
      note,
    })
  }

  // Manteniamo aggiornate anche le colonne legacy per compatibilità con le altre
  // sezioni, ma tutti i calcoli mensili autorevoli leggono lo storico sopra.
  const updates = rows.map((row) => updateCourseEnrollmentPricing({
    enrollmentId: row.id,
    payload: {
      quota_allievo_mensile: row.quota_allievo_mensile,
      quota_insegnante_mensile: row.quota_insegnante_mensile,
      percentuale_insegnante: row.percentuale_insegnante,
      pacchetto_nome: packageName,
      pacchetto_totale_mensile: total,
      note_pacchetto: note,
    },
  }))

  return Promise.all(updates)
}

export async function fetchStudentPackageDetails(studentId, { month = '' } = {}) {
  if (!studentId) return { enrollments: [] }
  const selectedMonth = month || new Date().toISOString().slice(0, 7)

  const fullSelect = `
    id,
    stato,
    note,
    tesseramento_id,
    corso_id,
    data_iscrizione,
    tariffa_mensile,
    quota_allievo_mensile,
    quota_insegnante_mensile,
    percentuale_insegnante,
    note_pacchetto,
    tipo_pagamento,
    data_inizio,
    data_fine,
    rinnovo_attivo,
    pacchetto_nome,
    pacchetto_totale_mensile,
    quota_pacchetto_percentuale,
    created_at,
    updated_at,
    corsi(id, nome, livello, giorno_settimana, ora_inizio, ora_fine, prezzo_mensile, insegnante)
  `

  const basicSelect = `
    id,
    stato,
    note,
    tesseramento_id,
    corso_id,
    data_iscrizione,
    tariffa_mensile,
    tipo_pagamento,
    data_inizio,
    data_fine,
    rinnovo_attivo,
    created_at,
    corsi(id, nome, livello, giorno_settimana, ora_inizio, ora_fine, prezzo_mensile)
  `

  async function run(selectText) {
    return orchideaSupabase
      .from('iscrizioni_corsi')
      .select(selectText)
      .eq('tesseramento_id', studentId)
      .order('created_at', { ascending: false })
      .limit(1000)
  }

  let res = await run(fullSelect)
  if (res.error && isMissingTableError(res.error)) return { enrollments: [] }
  if (res.error) {
    const retry = await run(basicSelect)
    if (retry.error) {
      if (isPermissionError(retry.error) || isMissingTableError(retry.error)) return { enrollments: [] }
      throw new Error(retry.error.message || 'Errore caricamento corsi collegati.')
    }
    res = retry
  }

  const history = await fetchPackagePricingHistoryForStudent(studentId)
  const enrollments = (res.data || [])
    .filter((row) => enrollmentIsActiveForMonth(row, selectedMonth))
    .map((row) => resolveEnrollmentPricing(row, history, selectedMonth, row.corsi || {}))

  return { enrollments, pricingHistory: history }
}

function teacherPaymentConfig(row = {}) {
  const paymentType = row.payment_type || row.tipo_compenso || row.pagamento_tipo || row.metodo_compenso || row.compenso_tipo || 'percentuale'
  const fixed = row.fixed_monthly_compensation ?? row.compenso_fisso_mensile ?? row.compenso_default_mensile ?? row.compenso_fisso ?? row.quota_fissa_mensile ?? null
  const percent = row.percentage_compensation ?? row.percentuale_compenso ?? row.percentuale_default ?? row.percentuale_default_insegnante ?? null
  const hourly = row.hourly_rate ?? row.compenso_orario ?? row.tariffa_oraria ?? row.quota_oraria ?? null
  return { paymentType, fixed, percent, hourly }
}

function teacherCoursePercentage(course, teacher, fallbackPercent) {
  const linked = (course?.teachers || []).find((item) => (
    (teacher?.id && item?.id && String(teacher.id) === String(item.id)) ||
    (lower(teacher?.full_name) && lower(teacher?.full_name) === lower(item?.full_name))
  ))
  const override = linked?.course_percentage_compensation
  if (override !== null && override !== undefined && override !== '') {
    const parsed = Number(override)
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0
  }
  const parsedFallback = Number(fallbackPercent || 0)
  return Number.isFinite(parsedFallback) ? Math.max(0, parsedFallback) : 0
}

function parseWeekday(value) {
  const key = lower(value)
  const map = {
    lunedi: 1, 'lunedì': 1, monday: 1,
    martedi: 2, 'martedì': 2, tuesday: 2,
    mercoledi: 3, 'mercoledì': 3, wednesday: 3,
    giovedi: 4, 'giovedì': 4, thursday: 4,
    venerdi: 5, 'venerdì': 5, friday: 5,
    sabato: 6, saturday: 6,
    domenica: 0, sunday: 0,
  }
  return map[key]
}

function parseTimeToMinutes(value) {
  const raw = text(value)
  if (!raw) return null
  const [hh, mm = '0'] = raw.split(':')
  const hours = Number(hh)
  const mins = Number(mm)
  if (!Number.isFinite(hours) || !Number.isFinite(mins)) return null
  return hours * 60 + mins
}

function countWeekdayOccurrences(selectedMonth, weekday) {
  if (weekday === undefined || weekday === null) return 0
  const year = Number(selectedMonth.slice(0, 4))
  const monthIndex = Number(selectedMonth.slice(5, 7)) - 1
  const lastDay = new Date(year, monthIndex + 1, 0).getDate()
  let count = 0
  for (let day = 1; day <= lastDay; day += 1) {
    const current = new Date(year, monthIndex, day)
    if (current.getDay() === weekday) count += 1
  }
  return count
}

function monthlyCourseHours(course, selectedMonth) {
  const weekday = parseWeekday(course.giorno_settimana)
  const start = parseTimeToMinutes(course.ora_inizio)
  const end = parseTimeToMinutes(course.ora_fine)
  if (weekday === undefined || start === null || end === null || end <= start) return 0
  const hoursPerLesson = (end - start) / 60
  return countWeekdayOccurrences(selectedMonth, weekday) * hoursPerLesson
}

export async function fetchTeacherMonthlyPayouts({ month = '' } = {}) {
  const selectedMonth = month || new Date().toISOString().slice(0, 7)

  const [enrollmentsRes, paymentsRes, pricingHistoryRes, teachers, courses] = await Promise.all([
    orchideaSupabase
      .from('iscrizioni_corsi')
      .select(`
        id,
        stato,
        tesseramento_id,
        corso_id,
        tariffa_mensile,
        quota_allievo_mensile,
        quota_insegnante_mensile,
        percentuale_insegnante,
        pacchetto_nome,
        pacchetto_totale_mensile,
        note_pacchetto,
        data_iscrizione,
        data_inizio,
        data_fine,
        rinnovo_attivo,
        tesseramenti (id, nome, cognome)
      `)
      .limit(10000),
    paymentTable().select('*').limit(10000),
    orchideaSupabase.from('nova_package_pricing_history').select('*').limit(20000),
    fetchOrchideaTeachers({ search: '' }).catch(() => []),
    fetchOrchideaCourses().catch(() => []),
  ])

  if (enrollmentsRes.error) {
    if (isPermissionError(enrollmentsRes.error) || isMissingTableError(enrollmentsRes.error)) return []
    throw new Error(enrollmentsRes.error.message || 'Errore caricamento compensi insegnanti.')
  }

  const courseById = new Map((courses || []).map((course) => [String(course.id), course]))
  const pricingHistory = pricingHistoryRes.error ? [] : (pricingHistoryRes.data || [])
  const enrollmentRows = (enrollmentsRes.data || [])
    .filter((row) => enrollmentIsActiveForMonth(row, selectedMonth))
    .map((row) => {
      const course = courseById.get(String(row.corso_id)) || null
      const pricedRow = resolveEnrollmentPricing(row, pricingHistory, selectedMonth, course || {})
      return {
        ...pricedRow,
        course,
        student_name: [row.tesseramenti?.nome, row.tesseramenti?.cognome].filter(Boolean).join(' ') || 'Allievo',
        student_quota: Math.max(0, Number(pricedRow.quota_allievo_mensile ?? pricedRow.tariffa_mensile ?? course?.prezzo_mensile ?? 0)),
      }
    })

  const dueByStudent = new Map()
  enrollmentRows.forEach((row) => {
    const studentId = String(row.tesseramento_id || '')
    if (!studentId) return
    dueByStudent.set(studentId, (dueByStudent.get(studentId) || 0) + row.student_quota)
  })

  const paymentsByStudent = new Map()
  if (!paymentsRes.error) {
    ;(paymentsRes.data || []).forEach((payment) => {
      const studentId = text(payment.tesseramento_id || payment.allievo_id || payment.student_id)
      if (!studentId) return
      if (!paymentsByStudent.has(studentId)) paymentsByStudent.set(studentId, [])
      paymentsByStudent.get(studentId).push(payment)
    })
  }

  const ledgerByStudent = new Map()
  dueByStudent.forEach((totalDue, studentId) => {
    ledgerByStudent.set(studentId, summarizeMonthlyTuitionPayments({
      payments: paymentsByStudent.get(studentId) || [],
      selectedMonth,
      totalDue,
    }))
  })

  // Per i compensi percentuali consideriamo solo l'importo realmente incassato.
  // Un pagamento parziale viene distribuito proporzionalmente sui corsi dell'allievo.
  const activeRows = enrollmentRows.map((row) => {
    const studentId = String(row.tesseramento_id || '')
    const ledger = ledgerByStudent.get(studentId) || { paid: 0 }
    const totalDue = dueByStudent.get(studentId) || 0
    const paidRatio = totalDue > 0 ? Math.min(ledger.paid / totalDue, 1) : 0
    return {
      ...row,
      paid_student_quota: row.student_quota * paidRatio,
      paid_ratio: paidRatio,
    }
  }).filter((row) => row.paid_student_quota > 0)

  const payouts = (teachers || []).map((teacher) => {
    const config = teacherPaymentConfig(teacher || {})
    const assignedCourses = (courses || []).filter((course) => (course.teachers || []).some((item) => lower(item.full_name) === lower(teacher.full_name) || String(item.id) === String(teacher.id)))
    const assignedCourseIds = new Set(assignedCourses.map((course) => String(course.id)))
    const rows = activeRows.filter((row) => assignedCourseIds.has(String(row.corso_id)))
    const paidTotal = rows.reduce((sum, row) => sum + row.paid_student_quota, 0)
    const studentsCount = new Set(rows.map((row) => row.tesseramento_id)).size
    const paidCourseIds = [...new Set(rows.map((row) => String(row.corso_id)))]

    let total = 0
    let detailRows = []

    if (lower(config.paymentType).includes('orar')) {
      detailRows = assignedCourses
        .filter((course) => paidCourseIds.includes(String(course.id)))
        .map((course) => {
          const hours = monthlyCourseHours(course, selectedMonth)
          const rate = Number(config.hourly || 0)
          const teacherQuota = hours * rate
          total += teacherQuota
          return {
            enrollment_id: `${teacher.id}-${course.id}-${selectedMonth}`,
            course_name: course.nome || 'Corso',
            course_level: course.livello || '',
            student_name: `${hours.toFixed(2)} ore nel mese`,
            student_quota: 0,
            teacher_quota: teacherQuota,
            percentuale_insegnante: null,
            method: `${rate.toFixed(2)} €/h`,
          }
        })
    } else if (lower(config.paymentType).includes('fiss')) {
      total = rows.length > 0 ? Number(config.fixed || 0) : 0
      detailRows = total > 0 ? [{
        enrollment_id: `${teacher.id}-${selectedMonth}`,
        course_name: 'Compenso mensile fisso',
        course_level: '',
        student_name: `${studentsCount} allievi paganti`,
        student_quota: paidTotal,
        teacher_quota: total,
        percentuale_insegnante: null,
        method: 'quota fissa mensile',
      }] : []
    } else {
      const fallbackPercent = Number(config.percent || 0)
      detailRows = rows.map((row) => {
        const percent = teacherCoursePercentage(row.course, teacher, fallbackPercent)
        const teacherQuota = row.paid_student_quota * percent / 100
        total += teacherQuota
        return {
          enrollment_id: `${teacher.id}-${row.id}`,
          course_name: row.course?.nome || 'Corso',
          course_level: row.course?.livello || '',
          student_name: row.student_name,
          student_quota: row.paid_student_quota,
          teacher_quota: teacherQuota,
          percentuale_insegnante: percent,
          method: `${percent}% su quota pagata`,
        }
      })
    }

    return {
      key: lower(teacher.full_name) || String(teacher.id),
      teacher_name: teacher.full_name,
      month: selectedMonth,
      total,
      students_count: studentsCount,
      courses_count: new Set(assignedCourses.map((course) => course.nome)).size,
      rows: detailRows,
    }
  })

  return payouts.sort((a, b) => b.total - a.total)
}

function normalizeTeacher(row = {}, table = 'insegnanti') {
  const fullName = row.full_name || row.nome_completo || row.nome || row.name || [row.cognome, row.nome].filter(Boolean).join(' ')
  const courses = Array.isArray(row.courses)
    ? row.courses
    : text(row.corsi || row.coursesText).split(',').map((item) => item.trim()).filter(Boolean)

  return {
    ...row,
    _table: table,
    id: row.id,
    full_name: fullName || 'Insegnante senza nome',
    email: row.email || '',
    phone: row.phone || row.telefono || row.cellulare || '',
    bio: row.bio || row.descrizione || row.note || '',
    courses,
    photo_url: row.photo_url || row.foto_url || row.avatar_url || '',
    photo_path: row.photo_path || row.foto_path || '',
    active: row.is_active ?? row.attivo ?? true,
    payment_type: row.payment_type || row.tipo_compenso || row.pagamento_tipo || row.metodo_compenso || row.compenso_tipo || 'percentuale',
    fixed_monthly_compensation: row.fixed_monthly_compensation ?? row.compenso_fisso_mensile ?? row.compenso_default_mensile ?? row.compenso_fisso ?? row.quota_fissa_mensile ?? '',
    percentage_compensation: row.percentage_compensation ?? row.percentuale_compenso ?? row.percentuale_default ?? row.percentuale_default_insegnante ?? '',
    hourly_rate: row.hourly_rate ?? row.compenso_orario ?? row.tariffa_oraria ?? row.quota_oraria ?? '',
    tax_code: row.tax_code || row.codice_fiscale || row.cf || '',
    birth_date: row.birth_date || row.data_nascita || '',
    birth_place: row.birth_place || row.luogo_nascita || '',
    birth_province: row.birth_province || row.provincia_nascita || '',
    residence_city: row.residence_city || row.comune_residenza || '',
    residence_province: row.residence_province || row.provincia_residenza || '',
    residence_address: row.residence_address || row.indirizzo_residenza || '',
    residence_postal_code: row.residence_postal_code || row.cap_residenza || '',
    iban: row.iban || '',
    bank_account_holder: row.bank_account_holder || row.intestatario_iban || '',
    contract_start_date: row.contract_start_date || row.contratto_data_inizio || '',
    contract_end_date: row.contract_end_date || row.contratto_data_fine || '',
    contract_role: row.contract_role || row.contratto_ruolo || '',
    contract_discipline: row.contract_discipline || row.contratto_disciplina || '',
    contract_duties: row.contract_duties || row.contratto_mansioni || '',
    contract_venue: row.contract_venue || row.contratto_sede || '',
    contract_days_turns: row.contract_days_turns || row.contratto_giorni_turni || '',
    contract_time_slots: row.contract_time_slots || row.contratto_fasce_orarie || '',
    contract_estimated_hours: row.contract_estimated_hours || row.contratto_ore_stimate || '',
    contract_notice_days: row.contract_notice_days ?? row.contratto_preavviso_giorni ?? 15,
    contract_compensation_frequency: row.contract_compensation_frequency || row.contratto_periodicita_compenso || 'mensile',
    contract_compensation_tax: row.contract_compensation_tax || row.contratto_compenso_lordo_netto || 'lordo',
    contract_compensation_description: row.contract_compensation_description || row.contratto_descrizione_compenso || '',
    contract_signing_place: row.contract_signing_place || row.contratto_luogo_firma || 'Saronno',
    contract_competent_court: row.contract_competent_court || row.contratto_foro || '',
    created_at: row.created_at || null,
  }
}

export async function fetchOrchideaTeachers({ search = '' } = {}) {
  const tables = ['insegnanti', 'teachers']
  let lastError = null

  for (const table of tables) {
    let query = orchideaSupabase.from(table).select('*').order('created_at', { ascending: false })
    if (search.trim()) {
      const q = search.trim()
      query = query.or(`nome.ilike.%${q}%,cognome.ilike.%${q}%,full_name.ilike.%${q}%,nome_completo.ilike.%${q}%,email.ilike.%${q}%`)
    }
    const { data, error } = await query
    if (!error) return (data || []).map((row) => normalizeTeacher(row, table))
    lastError = error
  }

  // Fallback sul vecchio archivio Nova, così la sezione resta usabile se il portale allievi non ha ancora la tabella insegnanti.
  let novaQuery = supabase.from('teachers').select('*').order('created_at', { ascending: false })
  if (search.trim()) {
    const q = search.trim()
    novaQuery = novaQuery.or(`full_name.ilike.%${q}%,email.ilike.%${q}%`)
  }
  const nova = await novaQuery
  if (nova.error) throw new Error(lastError?.message || nova.error.message || 'Errore caricamento insegnanti')
  return (nova.data || []).map((row) => normalizeTeacher(row, 'teachers_nova'))
}

function teacherPayloadForTable(payload, table) {
  const courses = text(payload.coursesText || payload.corsi || '').split(',').map((item) => item.trim()).filter(Boolean)
  if (table === 'teachers' || table === 'teachers_nova') {
    return {
      full_name: payload.full_name?.trim() || null,
      email: payload.email?.trim() || null,
      phone: payload.phone?.trim() || null,
      bio: payload.bio?.trim() || null,
      courses,
      photo_url: payload.photo_url || null,
      photo_path: payload.photo_path || null,
      payment_type: payload.payment_type || 'percentuale',
      fixed_monthly_compensation: payload.fixed_monthly_compensation === '' || payload.fixed_monthly_compensation === null || payload.fixed_monthly_compensation === undefined ? null : Number(payload.fixed_monthly_compensation || 0),
      percentage_compensation: payload.percentage_compensation === '' || payload.percentage_compensation === null || payload.percentage_compensation === undefined ? null : Number(payload.percentage_compensation || 0),
      hourly_rate: payload.hourly_rate === '' || payload.hourly_rate === null || payload.hourly_rate === undefined ? null : Number(payload.hourly_rate || 0),
      tax_code: payload.tax_code?.trim() || null,
      birth_date: payload.birth_date || null,
      birth_place: payload.birth_place?.trim() || null,
      birth_province: payload.birth_province?.trim() || null,
      residence_city: payload.residence_city?.trim() || null,
      residence_province: payload.residence_province?.trim() || null,
      residence_address: payload.residence_address?.trim() || null,
      residence_postal_code: payload.residence_postal_code?.trim() || null,
      iban: payload.iban?.replace(/\s+/g, '').toUpperCase() || null,
      bank_account_holder: payload.bank_account_holder?.trim() || null,
      contract_start_date: payload.contract_start_date || null,
      contract_end_date: payload.contract_end_date || null,
      contract_role: payload.contract_role?.trim() || null,
      contract_discipline: payload.contract_discipline?.trim() || null,
      contract_duties: payload.contract_duties?.trim() || null,
      contract_venue: payload.contract_venue?.trim() || null,
      contract_days_turns: payload.contract_days_turns?.trim() || null,
      contract_time_slots: payload.contract_time_slots?.trim() || null,
      contract_estimated_hours: payload.contract_estimated_hours?.trim() || null,
      contract_notice_days: payload.contract_notice_days === '' || payload.contract_notice_days === null || payload.contract_notice_days === undefined ? 15 : Number(payload.contract_notice_days || 15),
      contract_compensation_frequency: payload.contract_compensation_frequency || 'mensile',
      contract_compensation_tax: payload.contract_compensation_tax || 'lordo',
      contract_compensation_description: payload.contract_compensation_description?.trim() || null,
      contract_signing_place: payload.contract_signing_place?.trim() || 'Saronno',
      contract_competent_court: payload.contract_competent_court?.trim() || null,
    }
  }

  return {
    nome: payload.full_name?.trim() || null,
    email: payload.email?.trim() || null,
    telefono: payload.phone?.trim() || null,
    bio: payload.bio?.trim() || null,
    corsi: courses.join(', '),
    foto_url: payload.photo_url || null,
    foto_path: payload.photo_path || null,
    attivo: payload.active !== false,
    pagamento_tipo: payload.payment_type || 'percentuale',
    compenso_fisso_mensile: payload.fixed_monthly_compensation === '' || payload.fixed_monthly_compensation === null || payload.fixed_monthly_compensation === undefined ? null : Number(payload.fixed_monthly_compensation || 0),
    percentuale_compenso: payload.percentage_compensation === '' || payload.percentage_compensation === null || payload.percentage_compensation === undefined ? null : Number(payload.percentage_compensation || 0),
    compenso_orario: payload.hourly_rate === '' || payload.hourly_rate === null || payload.hourly_rate === undefined ? null : Number(payload.hourly_rate || 0),
    codice_fiscale: payload.tax_code?.trim() || null,
    data_nascita: payload.birth_date || null,
    luogo_nascita: payload.birth_place?.trim() || null,
    provincia_nascita: payload.birth_province?.trim() || null,
    comune_residenza: payload.residence_city?.trim() || null,
    provincia_residenza: payload.residence_province?.trim() || null,
    indirizzo_residenza: payload.residence_address?.trim() || null,
    cap_residenza: payload.residence_postal_code?.trim() || null,
    iban: payload.iban?.replace(/\s+/g, '').toUpperCase() || null,
    intestatario_iban: payload.bank_account_holder?.trim() || null,
    contratto_data_inizio: payload.contract_start_date || null,
    contratto_data_fine: payload.contract_end_date || null,
    contratto_ruolo: payload.contract_role?.trim() || null,
    contratto_disciplina: payload.contract_discipline?.trim() || null,
    contratto_mansioni: payload.contract_duties?.trim() || null,
    contratto_sede: payload.contract_venue?.trim() || null,
    contratto_giorni_turni: payload.contract_days_turns?.trim() || null,
    contratto_fasce_orarie: payload.contract_time_slots?.trim() || null,
    contratto_ore_stimate: payload.contract_estimated_hours?.trim() || null,
    contratto_preavviso_giorni: payload.contract_notice_days === '' || payload.contract_notice_days === null || payload.contract_notice_days === undefined ? 15 : Number(payload.contract_notice_days || 15),
    contratto_periodicita_compenso: payload.contract_compensation_frequency || 'mensile',
    contratto_compenso_lordo_netto: payload.contract_compensation_tax || 'lordo',
    contratto_descrizione_compenso: payload.contract_compensation_description?.trim() || null,
    contratto_luogo_firma: payload.contract_signing_place?.trim() || 'Saronno',
    contratto_foro: payload.contract_competent_court?.trim() || null,
    updated_at: new Date().toISOString(),
  }
}


async function mutateOrchideaTeacherViaNova(operation, teacherId = null, payload = null) {
  // Orchidea Allievi ha credenziali e policy diverse da Nova. Un browser
  // anon non puo' e non deve salvare dati fiscali o note degli insegnanti.
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
  const token = sessionData?.session?.access_token
  if (sessionError || !token) throw new Error('Sessione Nova scaduta: effettua nuovamente l’accesso.')
  const response = await fetch('/api/orchidea-payments-read', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    // La data di modifica è imposta dal server, non accettata dal client.
    body: JSON.stringify({
      operation: 'teacher-admin',
      action: operation,
      teacherId,
      payload: payload ? Object.fromEntries(
        Object.entries(payload).filter(([field]) => field !== 'updated_at'),
      ) : null,
    }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok || !result.ok) {
    throw new Error(result.error || 'Impossibile salvare i dati dell’insegnante.')
  }
  return result
}

export async function createOrchideaTeacher(payload) {
  const clean = teacherPayloadForTable(payload, 'insegnanti')
  const result = await mutateOrchideaTeacherViaNova('create', null, clean)
  return normalizeTeacher(result.teacher, 'insegnanti')
}

export async function updateOrchideaTeacher(row, payload) {
  const table = row?._table || 'insegnanti'
  if (table !== 'teachers_nova') {
    const clean = teacherPayloadForTable(payload, 'insegnanti')
    const result = await mutateOrchideaTeacherViaNova('update', row.id, clean)
    return normalizeTeacher(result.teacher, 'insegnanti')
  }

  // Compatibilita' con le vecchie schede conservate esclusivamente in Nova.
  const { data, error } = await supabase.from('teachers')
    .update(teacherPayloadForTable(payload, table))
    .eq('id', row.id)
    .select('*')
    .single()
  if (error) throw new Error(error.message || 'Errore modifica insegnante Nova')
  return normalizeTeacher(data, table)
}

export async function deleteOrchideaTeacher(row) {
  const table = row?._table || 'insegnanti'
  if (table !== 'teachers_nova') {
    await mutateOrchideaTeacherViaNova('delete', row.id)
    return true
  }
  const { error } = await supabase.from('teachers').delete().eq('id', row.id)
  if (error) throw new Error(error.message || 'Errore eliminazione insegnante Nova')
  return true
}

export async function changeTesseratoPassword({ student, newPassword }) {
  if (!student?.auth_user_id && !student?.email) {
    throw new Error('Questo corsista non ha auth_user_id né email collegabile.')
  }
  if (!newPassword || newPassword.length < 6) throw new Error('La password deve avere almeno 6 caratteri.')

  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.access_token) throw new Error('Sessione admin Nova non disponibile.')

  const response = await fetch('/api/orchidea-auth-users', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({
      user_id: student.auth_user_id || null,
      email: String(student.email || '').trim().toLowerCase(),
      password: newPassword,
    }),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || 'Errore modifica password corsista')
  return payload
}

export { updateTesserato }
