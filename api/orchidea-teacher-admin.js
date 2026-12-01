import { createClient } from '@supabase/supabase-js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const WRITABLE_FIELDS = new Set([
  'nome', 'email', 'telefono', 'bio', 'corsi',
  'foto_url', 'foto_path', 'attivo', 'pagamento_tipo',
  'compenso_fisso_mensile', 'percentuale_compenso', 'compenso_orario',
  'codice_fiscale', 'data_nascita', 'luogo_nascita', 'provincia_nascita',
  'comune_residenza', 'provincia_residenza', 'indirizzo_residenza', 'cap_residenza',
  'iban', 'intestatario_iban', 'contratto_data_inizio', 'contratto_data_fine',
  'contratto_ruolo', 'contratto_disciplina', 'contratto_mansioni',
  'contratto_sede', 'contratto_giorni_turni', 'contratto_fasce_orarie',
  'contratto_ore_stimate', 'contratto_preavviso_giorni',
  'contratto_periodicita_compenso', 'contratto_compenso_lordo_netto',
  'contratto_descrizione_compenso', 'contratto_luogo_firma', 'contratto_foro',
])
const NUMBERS = new Set(['compenso_fisso_mensile', 'percentuale_compenso', 'compenso_orario', 'contratto_preavviso_giorni'])
const DATES = new Set(['data_nascita', 'contratto_data_inizio', 'contratto_data_fine'])
const fail = (message, status = 400) => Object.assign(new Error(message), { status })
const createAdmin = (url, key) => createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
})

async function requireNovaAdmin(req) {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || ''
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!url || !key) throw fail('Servizio Nova non configurato.', 503)
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim()
  if (!token) throw fail('Accesso Nova richiesto.', 401)

  const nova = createAdmin(url, key)
  const { data: current, error: authError } = await nova.auth.getUser(token)
  if (authError || !current?.user) throw fail('Sessione Nova non valida.', 401)
  let result = await nova.from('users').select('role,is_active').eq('id', current.user.id).maybeSingle()
  if (result.error) throw fail('Impossibile controllare i permessi Nova.', 503)
  if (!result.data && current.user.email) {
    result = await nova.from('users').select('role,is_active').ilike('email', current.user.email).maybeSingle()
    if (result.error) throw fail('Impossibile controllare i permessi Nova.', 503)
  }
  if (String(result.data?.role || '').toLowerCase() !== 'admin' || result.data?.is_active === false) {
    throw fail('Solo gli amministratori Nova possono modificare gli insegnanti.', 403)
  }
}

function orchideaAdmin() {
  const novaUrl = String(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '')
  const url = String(process.env.ORCHIDEA_SUPABASE_URL || process.env.VITE_ORCHIDEA_SUPABASE_URL || novaUrl).replace(/\/$/, '')
  const key = process.env.ORCHIDEA_SUPABASE_SERVICE_ROLE_KEY || (url === novaUrl ? process.env.SUPABASE_SERVICE_ROLE_KEY : '')
  if (!url || !key) throw fail('Configurazione server Orchidea mancante. Nessun dato modificato.', 503)
  return createAdmin(url, key)
}

function validatePayload(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('Dati insegnante non validi.')
  const cleaned = {}
  for (const [field, value] of Object.entries(input)) {
    if (!WRITABLE_FIELDS.has(field)) throw fail('Campo non modificabile: ' + field)
    if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw fail('Valore non valido: ' + field)
    }
    if (NUMBERS.has(field)) {
      if (value === null || value === '') { cleaned[field] = null; continue }
      const number = Number(value)
      if (!Number.isFinite(number) || number < 0 || number > 10000000) throw fail('Importo non valido: ' + field)
      if (field === 'contratto_preavviso_giorni' && !Number.isInteger(number)) throw fail('Giorni di preavviso non validi.')
      cleaned[field] = number
    } else if (field === 'attivo') {
      if (typeof value !== 'boolean') throw fail('Stato insegnante non valido.')
      cleaned[field] = value
    } else if (DATES.has(field)) {
      if (value !== null && value !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
        throw fail('Data non valida: ' + field)
      }
      cleaned[field] = value || null
    } else {
      if (value !== null && typeof value !== 'string') throw fail('Campo testo non valido: ' + field)
      if (typeof value === 'string' && value.length > (field === 'bio' ? 10000 : 4000)) {
        throw fail('Testo troppo lungo nel campo ' + field)
      }
      cleaned[field] = value
    }
  }
  if (!Object.keys(cleaned).length) throw fail('Nessuna modifica da applicare.')
  if (Object.hasOwn(cleaned, 'nome') && !String(cleaned.nome || '').trim()) throw fail('Il nome insegnante è obbligatorio.')
  return cleaned
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Metodo non consentito.' })
  res.setHeader('Cache-Control', 'no-store')
  try {
    await requireNovaAdmin(req)
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})
    const operation = String(body.operation || '')
    if (!['create', 'update', 'delete'].includes(operation)) throw fail('Operazione non valida.')
    const id = String(body.teacherId || '')
    if (operation !== 'create' && !UUID_RE.test(id)) throw fail('Insegnante non valido.')

    const db = orchideaAdmin()
    if (operation === 'delete') {
      const { error } = await db.from('insegnanti').delete().eq('id', id)
      if (error) throw fail('Impossibile eliminare insegnante: ' + error.message, 409)
      return res.status(200).json({ ok: true, deleted: true })
    }

    const payload = validatePayload(body.payload)
    if (operation === 'create') {
      if (!String(payload.nome || '').trim()) throw fail('Il nome insegnante è obbligatorio.')
      const { data, error } = await db.from('insegnanti').insert(payload).select('*').single()
      if (error) throw fail('Impossibile creare insegnante: ' + error.message, 409)
      return res.status(200).json({ ok: true, teacher: data })
    }

    const { data, error } = await db
      .from('insegnanti')
      .update({ ...payload, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('*')
      .maybeSingle()
    if (error) throw fail('Impossibile salvare insegnante: ' + error.message, 409)
    if (!data) throw fail('Scheda insegnante non trovata. Ricarica la pagina.', 404)
    return res.status(200).json({ ok: true, teacher: data })
  } catch (error) {
    console.error('orchidea-teacher-admin:', error)
    return res.status(error?.status || 500).json({
      error: error?.status && error.status < 500 ? error.message : 'Errore nel salvataggio insegnante. Nessuna autorizzazione è stata ampliata.',
    })
  }
}
