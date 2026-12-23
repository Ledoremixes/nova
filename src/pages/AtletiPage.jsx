import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BadgeCheck, BookOpen, BookOpenCheck, CheckCircle2, ChevronDown, Download, IdCard, Mail, Phone, Plus, Search, ShieldCheck, Sparkles, Trash2, UserCheck, X } from 'lucide-react'
import { useAuth } from '../context/authContext'
import { addCourseParticipant, ceaseStudentCoursesForMonth, fetchOrchideaCourses, fetchOrchideaStudents, removeCourseParticipantForMonth, updateTesserato } from '../api/orchideaEntities'
import { fetchTesseratoDetails } from '../api/tesserati'
import { invalidatePaymentsReadCache } from '../api/orchideaPayments'
import { fetchPackagesCatalog } from '../api/packagesCatalog'
import { COURSE_MEMBERSHIP_FEE, EVENT_MEMBERSHIP_FEE, fetchMembershipFeeRecords, markConvertedCorsistaMembership, resolveMembershipFeeState, setMembershipFeePaidAmount } from '../api/membershipFees'
import { resolveCoursePricing } from '../lib/coursePriceList'
import { enrollmentIsActiveForMonth } from '../lib/packagePricing'
import { buildOpesCsv } from '../lib/opesCsv'
import '../styles/AtletiPage.css'
import '../styles/StudentProfileMobile.css'

function fullName(row) {
  return row.nomeCompleto || `${row.nome || ''} ${row.cognome || ''}`.trim() || 'Senza nome'
}

function initials(row) {
  return fullName(row).split(' ').filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase() || '?'
}

function money(value) {
  const number = Number(value || 0)
  if (!Number.isFinite(number)) return '—'
  return new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' }).format(number)
}

function firstMembershipChargeMonth(enrollments = [], currentMonth) {
  const months = (Array.isArray(enrollments) ? enrollments : [])
    .map((row) => row.data_inizio || row.data_iscrizione || row.created_at || '')
    .map((value) => String(value || '').slice(0, 7))
    .filter((value) => /^\d{4}-\d{2}$/.test(value) && value >= currentMonth)
    .sort()
  return months[0] || currentMonth
}

export default function AtletiPage() {
  const { role } = useAuth()
  const currentRole = String(role || '').trim().toLowerCase()
  const isAdmin = currentRole === 'admin'
  const canEdit = currentRole === 'admin' || currentRole === 'user'
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const onlyCorsisti = true
  const [selectedCourseIds, setSelectedCourseIds] = useState([])
  const [selected, setSelected] = useState(null)
  const [selectedCourseId, setSelectedCourseId] = useState('')
  const [courseFeedback, setCourseFeedback] = useState('')
  const [courseEffectiveMonth, setCourseEffectiveMonth] = useState(() => new Date().toISOString().slice(0, 7))
  const [cessationTarget, setCessationTarget] = useState(null)
  const [cessationMonth, setCessationMonth] = useState(() => new Date().toISOString().slice(0, 7))
  const [cessationFeedback, setCessationFeedback] = useState('')

  const studentsQuery = useQuery({
    queryKey: ['orchidea-atleti-corsisti'],
    queryFn: () => fetchOrchideaStudents({ onlyCorsisti: false }),
    staleTime: 3 * 60_000,
    gcTime: 15 * 60_000,
  })

  const coursesQuery = useQuery({
    queryKey: ['orchidea-courses-for-atleti'],
    queryFn: fetchOrchideaCourses,
  })

  const packagesQuery = useQuery({
    queryKey: ['nova-packages-catalog', { activeOnly: true }],
    queryFn: () => fetchPackagesCatalog({ includeInactive: false }),
  })

  const membershipFeesQuery = useQuery({
    queryKey: ['nova-membership-fees'],
    queryFn: fetchMembershipFeeRecords,
  })

  const detailsQuery = useQuery({
    queryKey: ['atleta-details-courses', selected?.id],
    queryFn: () => fetchTesseratoDetails(selected.id),
    enabled: !!selected?.id,
  })

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }) => updateTesserato(id, payload),
    onSuccess: (updated) => {
      if (selected?.id === updated?.id) setSelected((current) => current ? { ...current, ...updated, raw: updated } : current)
      queryClient.invalidateQueries({ queryKey: ['orchidea-atleti-corsisti'] })
      queryClient.invalidateQueries({ queryKey: ['tesseramenti-orchidea'] })
    },
  })

  const membershipFeeMutation = useMutation({
    mutationFn: setMembershipFeePaidAmount,
    onSuccess: (updated) => {
      queryClient.setQueryData(['nova-membership-fees'], (current = []) => {
        const rows = Array.isArray(current) ? current : []
        const exists = rows.some((item) => String(item.tesseramento_id) === String(updated.tesseramento_id))
        return exists
          ? rows.map((item) => String(item.tesseramento_id) === String(updated.tesseramento_id) ? updated : item)
          : [...rows, updated]
      })
      queryClient.invalidateQueries({ queryKey: ['nova-membership-fees'] })
      queryClient.invalidateQueries({ queryKey: ['orchidea-allievi-payments'] })
    },
  })

  const cessationMutation = useMutation({
    mutationFn: ceaseStudentCoursesForMonth,
    onSuccess: (result) => {
      invalidatePaymentsReadCache()
      const targetId = cessationTarget?.id
      setCessationTarget(null)
      setCessationFeedback(`Cessazione dal mese ${result.from_month}: ${result.closed_courses} corsi chiusi e ${result.cancelled_future_courses} iscrizioni future annullate. Storico e incassi conservati.`)
      setSelected((previous) => previous?.id === targetId
        ? { ...previous, is_corsista: false, raw: { ...(previous.raw || {}), is_corsista: false } }
        : previous)
      for (const key of [
        ['orchidea-atleti-corsisti'], ['tesseramenti-orchidea'],
        ['atleta-details-courses'], ['tesserato-details'],
        ['guided-payment-student'], ['orchidea-allievi-payments'],
        ['orchidea-teacher-payouts'],
      ]) queryClient.invalidateQueries({ queryKey: key })
    },
  })

  function openStudentCourses(row) {
    setSelected(row)
    setCourseEffectiveMonth(new Date().toISOString().slice(0, 7))
    setCourseFeedback('')
  }

  function confirmCourseRemoval(item) {
    const courseName = item.corsi?.nome || 'questo corso'
    if (!window.confirm(`Terminare ${courseName} dal mese ${courseEffectiveMonth}? I mesi precedenti e i pagamenti già registrati non saranno cancellati.`)) return
    setCourseFeedback('')
    removeCourseMutation.mutate({
      studentId: selected.id, courseId: item.corso_id, month: courseEffectiveMonth,
    })
  }

  const addCourseMutation = useMutation({
    mutationFn: addCourseParticipant,
    onSuccess: (result) => {
      invalidatePaymentsReadCache()
      setCourseFeedback(result?._nova_reused
        ? 'L’allievo era già iscritto a questo corso: iscrizione verificata, nessun duplicato creato.'
        : 'Corso aggiunto correttamente alla scheda dell’allievo.')
      queryClient.invalidateQueries({ queryKey: ['atleta-details-courses'] })
      queryClient.invalidateQueries({ queryKey: ['orchidea-courses'] })
      queryClient.invalidateQueries({ queryKey: ['orchidea-allievi-payments'] })
      setSelectedCourseId('')
    },
  })

  const removeCourseMutation = useMutation({
    mutationFn: removeCourseParticipantForMonth,
    onSuccess: () => {
      invalidatePaymentsReadCache()
      queryClient.invalidateQueries({ queryKey: ['atleta-details-courses'] })
      queryClient.invalidateQueries({ queryKey: ['orchidea-courses'] })
      queryClient.invalidateQueries({ queryKey: ['orchidea-allievi-payments'] })
    },
  })

  const rows = useMemo(() => studentsQuery.data || [], [studentsQuery.data])
  const courses = coursesQuery.data || []
  const details = detailsQuery.data || { enrollments: [], payments: [] }
  const currentMonth = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }).slice(0, 7)
  const activeEnrollments = (details.enrollments || []).filter((item) => enrollmentIsActiveForMonth(item, courseEffectiveMonth))
  const membershipChargeMonth = firstMembershipChargeMonth(details.enrollments || [], currentMonth)

  const courseIndex = useMemo(() => {
    const options = new Map()
    const activeByStudent = new Map()
    const historyByStudent = new Map()
    const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }).slice(0, 7)
    for (const course of courses) {
      for (const enrollment of course.iscrizioni_corsi || []) {
        const studentId = enrollment.tesseramento_id || enrollment.tesseramenti?.id
        if (!studentId) continue
        const courseId = String(course.id)
        if (!historyByStudent.has(String(studentId))) historyByStudent.set(String(studentId), new Set())
        historyByStudent.get(String(studentId)).add(courseId)
        if (!enrollmentIsActiveForMonth(enrollment, month)) continue
        options.set(courseId, { id: courseId, label: [course.nome, course.livello].filter(Boolean).join(' · ') })
        if (!activeByStudent.has(String(studentId))) activeByStudent.set(String(studentId), new Set())
        activeByStudent.get(String(studentId)).add(courseId)
      }
    }
    return {
      options: [...options.values()].sort((a, b) => a.label.localeCompare(b.label, 'it')),
      activeByStudent,
      historyByStudent,
    }
  }, [courses])

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    return rows.filter((row) => {
      const courseIds = courseIndex.activeByStudent.get(String(row.id)) || new Set()
      const historyIds = courseIndex.historyByStudent.get(String(row.id)) || new Set()
      const courseNames = [...historyIds].map((id) => courses.find((course) => String(course.id) === id)).filter(Boolean).map((course) => [course.nome, course.livello].filter(Boolean).join(' '))
      const currentCorsista = row.is_corsista === true
      // La ricerca può includere ex corsisti, riconosciuti da iscrizioni ai corsi.
      // I tesserati senza corsi non entrano mai nella sezione Corsisti.
      if (onlyCorsisti && !currentCorsista && !(term && historyIds.size > 0)) return false
      if (selectedCourseIds.length && !selectedCourseIds.every((id) => courseIds.has(String(id)))) return false
      if (!term) return true
      return [fullName(row), row.email, row.telefono, row.cf, row.numero_tessera, ...courseNames]
        .some((value) => String(value || '').toLowerCase().includes(term))
    })
  }, [rows, search, onlyCorsisti, selectedCourseIds, courseIndex, courses])

  const opesCorsisti = useMemo(() => {
    const term = search.trim().toLowerCase()
    return rows.filter((row) => {
      if (!row.is_corsista) return false
      if (!term) return true
      return [fullName(row), row.email, row.telefono, row.cf, row.numero_tessera]
        .some((value) => String(value || '').toLowerCase().includes(term))
    })
  }, [rows, search])

  const assignedCourseIds = new Set(activeEnrollments.map((item) => String(item.corso_id)))
  const availableCourses = courses.filter((course) => !assignedCourseIds.has(String(course.id)))
  const assignedCourses = activeEnrollments.map((item) => ({
    ...(courses.find((course) => String(course.id) === String(item.corso_id)) || {}),
    ...(item.corsi || {}),
  })).filter((course) => course.id || course.nome)
  const recommendedMonthly = resolveCoursePricing(assignedCourses, packagesQuery.data || [], 'mensile')
  const membershipFeeMap = new Map((membershipFeesQuery.data || []).map((item) => [String(item.tesseramento_id), item]))
  const selectedMembershipFee = selected ? resolveMembershipFeeState(selected, membershipFeeMap.get(String(selected.id))) : null
  const selectedMembershipChoice = selectedMembershipFee?.status === 'paid'
    ? 'paid'
    : Number(selectedMembershipFee?.paid_amount || 0) === EVENT_MEMBERSHIP_FEE
      ? 'event'
      : 'unpaid'

  async function toggleCorsista(row) {
    if (!canEdit) return
    if (row.is_corsista) {
      setCessationTarget(row)
      setCessationMonth(new Date().toISOString().slice(0, 7))
      cessationMutation.reset()
      return
    }
    if (!row.is_corsista) {
      try {
        await markConvertedCorsistaMembership(row)
        queryClient.invalidateQueries({ queryKey: ['nova-membership-fees'] })
      } catch (error) {
        console.warn('Quota tessera assicurativa non inizializzata:', error)
      }
    }
    updateMutation.mutate({
      id: row.id,
      payload: {
        ...row.raw,
        is_corsista: !row.is_corsista,
      },
    })
  }

  function addSelectedCourse(e) {
    e.preventDefault()
    if (!selected?.id || !selectedCourseId) return
    setCourseFeedback('')
    addCourseMutation.mutate({
      courseId: selectedCourseId,
      studentId: selected.id,
      tariffaMensile: null,
    })
  }

  function handleExportOpesCorsisti() {
    const { csv, exportedCount, skipped } = buildOpesCsv(opesCorsisti)

    if (exportedCount === 0) {
      alert('Nessun corsista esportabile: controlla che i codici fiscali siano validi.')
      return
    }

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'TESSERAMENTI_CORSISTI_ORCHIDEA_OPES_2026_2027.csv'
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)

    if (skipped.length > 0) {
      const preview = skipped
        .slice(0, 8)
        .map(({ student }) => fullName(student))
        .join(', ')
      const more = skipped.length > 8 ? ` e altri ${skipped.length - 8}` : ''
      alert(
        `CSV OPES creato con ${exportedCount} corsisti. Esclusi ${skipped.length} record perché il codice fiscale non permette di ricavare la data di nascita: ${preview}${more}.`
      )
    }
  }

  return (
    <section className="page atleti-corsisti-page">
      <div className="dashboard-hero atleti-directory-hero">
        <div>
          <div className="dashboard-hero__eyebrow">Corsisti</div>
          <h2 className="dashboard-hero__title">Archivio corsisti da Orchidea Allievi</h2>
          <p className="dashboard-hero__text">Cerca i corsisti, gestisci il ruolo corsista e assegna uno o più corsi direttamente dalla scheda atleta.</p>
        </div>
      </div>

      <div className="stats-grid atleti-directory-stats">
        <div className="page-card tesserati-stat-card"><span>Totale anagrafiche</span><strong>{rows.length}</strong></div>
        <div className="page-card tesserati-stat-card"><span>Corsisti</span><strong>{rows.filter((r) => r.is_corsista).length}</strong></div>
        <div className="page-card tesserati-stat-card"><span>Visibili ora</span><strong>{filtered.length}</strong></div>
      </div>

      <div className="page-card atleti-directory-card">
        <div className="section-head">
          <div>
            <h2>Corsisti</h2>
            <p>Cerca per dati personali o seleziona uno o più corsi attivi per restringere l’elenco.</p>
          </div>
          {isAdmin ? (
            <button
              className="topbar__button atleti-opes-export"
              type="button"
              onClick={handleExportOpesCorsisti}
              disabled={opesCorsisti.length === 0}
              title="Esporta nel formato OPES i corsisti filtrati"
            >
              <Download size={17} />
              Scarica CSV OPES
            </button>
          ) : null}
        </div>

        <div className="toolbar toolbar--wrap atleti-toolbar">
          <label className="searchWrapper atleti-search-field">
            <Search size={19} aria-hidden="true" />
            <input className="searchInput" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Cerca corsista per nome, email, telefono, CF, tessera o corso…" />
            {search ? <button type="button" className="atleti-search-clear" aria-label="Cancella ricerca" onClick={() => setSearch('')}><X size={16}/></button> : null}
          </label>
          <div className="atleti-filter-row">
            <div className="atleti-only-badge"><UserCheck size={18}/><span><strong>Solo corsisti</strong><small>La ricerca include gli ex corsisti con corsi in archivio</small></span></div>
            <details className="atleti-course-filter">
              <summary><BookOpen size={17}/><span>{selectedCourseIds.length ? `${selectedCourseIds.length} corsi selezionati` : 'Filtra per corsi'}</span><ChevronDown size={16}/></summary>
              <div className="atleti-course-filter-popover">
                <div><strong>Corsi attivi</strong><small>Mostra corsisti iscritti a tutti i corsi selezionati.</small></div>
                {coursesQuery.isLoading ? <p>Caricamento corsi…</p> : courseIndex.options.length ? <div className="atleti-course-filter-options">{courseIndex.options.map((course) => <label key={course.id}><input type="checkbox" checked={selectedCourseIds.includes(course.id)} onChange={(event) => setSelectedCourseIds((current) => event.target.checked ? [...current, course.id] : current.filter((id) => id !== course.id))}/><span>{course.label}</span></label>)}</div> : <p>Nessun corso attivo disponibile.</p>}
                {selectedCourseIds.length ? <button type="button" onClick={() => setSelectedCourseIds([])}>Rimuovi filtri corsi</button> : null}
              </div>
            </details>
            {(search || selectedCourseIds.length) ? <button type="button" className="atleti-clear-filters" onClick={() => { setSearch(''); setSelectedCourseIds([]) }}>Azzera filtri</button> : null}
          </div>
          {selectedCourseIds.length ? <div className="atleti-selected-courses">{selectedCourseIds.map((id) => { const course = courseIndex.options.find((item) => item.id === id); return course ? <button type="button" key={id} onClick={() => setSelectedCourseIds((current) => current.filter((value) => value !== id))}>{course.label}<X size={13}/></button> : null })}</div> : null}
        </div>

        {cessationFeedback ? <div className="info-box" role="status">{cessationFeedback}</div> : null}
        {updateMutation.error ? <p className="form-error">{updateMutation.error.message}</p> : null}
        {studentsQuery.isLoading ? <p>Caricamento atleti…</p> : null}
        {studentsQuery.error ? <p className="form-error">Errore: {studentsQuery.error.message}</p> : null}
        {coursesQuery.error ? <p className="form-error">Errore caricamento corsi: {coursesQuery.error.message}</p> : null}

        <div className="tableWrap atleti-directory-tablewrap">
          <table className="dataTable atleti-directory-table">
            <thead><tr><th>Atleta</th><th>Email</th><th>Telefono</th><th>Cod. fiscale</th><th>Tessera</th><th>Ruolo</th><th>Corsi attivi</th><th>Tessera corsista</th><th>Azioni</th></tr></thead>
            <tbody>
              {filtered.length === 0 ? <tr><td colSpan="9">Nessun corsista trovato con questi filtri.</td></tr> : filtered.map((row) => {
                const feeState = resolveMembershipFeeState(row, membershipFeeMap.get(String(row.id)))
                return <tr key={row.id}>
                  <td><div className="tesserati-person-cell"><span className="tesserati-avatar">{initials(row)}</span><div><strong>{fullName(row)}</strong><small>{row.stagione || 'Stagione non indicata'}</small></div></div></td>
                  <td>{row.email || '—'}</td>
                  <td>{row.telefono || '—'}</td>
                  <td>{row.cf || '—'}</td>
                  <td>{row.numero_tessera || '—'}</td>
                  <td><span className="nova-pill nova-pill--ok">{row.is_corsista ? 'Corsista' : 'Ex corsista'}</span></td>
                  <td><div className="atleti-course-tags">{[...(courseIndex.activeByStudent.get(String(row.id)) || [])].map((id) => courseIndex.options.find((item) => item.id === id)).filter(Boolean).map((course) => <span key={course.id}>{course.label}</span>)}{!(courseIndex.activeByStudent.get(String(row.id))?.size) ? <small>Nessun corso attivo</small> : null}</div></td>
                  <td>{row.is_corsista ? <span className={`atleti-membership-pill is-${feeState.status}`}>{feeState.status === 'paid' ? 'Pagata €25' : feeState.status === 'partial' ? (Number(feeState.paid_amount) === EVENT_MEMBERSHIP_FEE ? 'Serata €3 · +€22' : `Parziale €${feeState.paid_amount} · +€${feeState.remaining}`) : 'Da pagare €25'}</span> : <span className="nova-pill nova-pill--neutral">—</span>}</td>
                  <td><div className="rowActions"><button className="actionBtn atleti-action-course" onClick={() => openStudentCourses(row)}>Scheda corsi</button>{canEdit ? <button className={`actionBtn atleti-action-role ${row.is_corsista ? 'is-remove' : 'is-add'}`} onClick={() => toggleCorsista(row)}>{row.is_corsista ? 'Rimuovi corsista' : 'Rendi corsista'}</button> : null}</div></td>
                </tr>
              })}
            </tbody>
          </table>
        </div>
      </div>

      {cessationTarget ? (
        <div className="modalOverlay atleti-cessation-overlay" onClick={() => { if (!cessationMutation.isPending) setCessationTarget(null) }}>
          <div className="modalCard atleti-cessation-card" role="dialog" aria-modal="true" aria-label="Termina iscrizioni del corsista" onClick={(event) => event.stopPropagation()}>
            <div className="atleti-cessation-header">
              <h3>Termina corsi e rimuovi corsista</h3>
              <p>{fullName(cessationTarget)} · {cessationTarget.numero_tessera || 'tesserato'}</p>
            </div>
            <label className="atleti-cessation-field">
              <strong>Da quale mese non deve più essere conteggiato?</strong>
              <input type="month" value={cessationMonth} onChange={(event) => setCessationMonth(event.target.value)} />
            </label>
            <p className="atleti-cessation-explanation">
              Tutti i corsi terminano dal mese selezionato e la persona diventa un semplice tesserato.
              I mesi precedenti, lo storico e gli incassi già registrati restano invariati.
              I pagamenti eventualmente incassati in anticipo non vengono rimborsati automaticamente.
            </p>
            {cessationMutation.error ? <p className="form-error" role="alert">{cessationMutation.error.message}</p> : null}
            <div className="atleti-cessation-actions">
              <button type="button" className="actionBtn" disabled={cessationMutation.isPending} onClick={() => setCessationTarget(null)}>Annulla</button>
              <button type="button" className="topbar__button topbar__button--primary" disabled={!/^\d{4}-(0[1-9]|1[0-2])$/.test(cessationMonth) || cessationMutation.isPending}
                onClick={() => cessationMutation.mutate({ studentId: cessationTarget.id, month: cessationMonth })}>
                {cessationMutation.isPending ? 'Chiusura corsi…' : 'Conferma cessazione'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {selected ? (
        <div className="modalOverlay student-profile-overlay" onClick={() => setSelected(null)}>
          <div className="modalCard large-modal atleti-course-modal" onClick={(e) => e.stopPropagation()}>
            <div className="atleti-course-hero">
              <div className="atleti-course-identity">
                <span className="atleti-course-avatar">{initials(selected)}</span>
                <div>
                  <div className="dashboard-hero__eyebrow">Scheda corsi atleta</div>
                  <h3>{fullName(selected)}</h3>
                  <p>Collega i corsi, controlla il pacchetto mensile e prepara le quote nella sezione Pagamenti.</p>
                  <div className="atleti-course-hero-chips">
                    <span className={selected.is_corsista ? 'nova-pill nova-pill--ok' : 'nova-pill nova-pill--neutral'}>{selected.is_corsista ? 'Corsista' : 'Tesserato'}</span>
                    <span className="nova-pill nova-pill--neutral">{selected.numero_tessera || 'Senza tessera'}</span>
                    <span className="nova-pill nova-pill--neutral">{activeEnrollments.length} corsi collegati</span>
                  </div>
                </div>
              </div>
              <button className="student-profile-close" onClick={() => setSelected(null)}>Chiudi</button>
            </div>

            <div className="atleti-course-summary-grid">
              <div className="atleti-profile-card">
                <div className="atleti-profile-card__head">
                  <UserCheck size={22} />
                  <div>
                    <h3>Dati atleta</h3>
                    <p>Anagrafica collegata a Orchidea Allievi.</p>
                  </div>
                </div>
                <div className="atleti-profile-facts">
                  <span><Mail size={16} /><strong>Email</strong><em>{selected.email || '—'}</em></span>
                  <span><Phone size={16} /><strong>Telefono</strong><em>{selected.telefono || '—'}</em></span>
                  <span><IdCard size={16} /><strong>Codice fiscale</strong><em>{selected.cf || '—'}</em></span>
                  <span><BadgeCheck size={16} /><strong>Tessera</strong><em>{selected.numero_tessera || '—'}</em></span>
                </div>
              </div>

              <div className="atleti-package-card">
                <div className="atleti-package-icon"><BookOpenCheck size={26} /></div>
                <span>Listino automatico</span>
                <strong>{recommendedMonthly ? money(recommendedMonthly.prezzo) : money(0)}</strong>
                <p>{recommendedMonthly ? recommendedMonthly.pricing_group_label : 'Assegna almeno un corso per calcolare il pacchetto.'}</p>
                {recommendedMonthly ? <small>{recommendedMonthly.nome}</small> : null}
                {recommendedMonthly?.components?.length ? <div className="atleti-package-breakdown">{recommendedMonthly.components.map((component) => <small key={`atleta-price-${component.id}`}><span>{component.nome}</span><b>{money(component.prezzo)}</b></small>)}</div> : null}
              </div>
            </div>

            {selectedMembershipFee ? <div className={`atleti-membership-card is-${selectedMembershipFee.status}`}>
              <div className="atleti-membership-card__icon"><ShieldCheck size={25} /></div>
              <div className="atleti-membership-card__copy">
                <div className="dashboard-hero__eyebrow">Tessera assicurativa corsista</div>
                <h3>{selectedMembershipFee.status === 'paid' ? 'Pagamento completo' : selectedMembershipFee.status === 'partial' ? 'Differenza da incassare' : 'Pagamento da incassare'}</h3>
                <p>Quota corsista {money(COURSE_MEMBERSHIP_FEE)}. Il tesseramento serata vale {money(EVENT_MEMBERSHIP_FEE)}: se era già stato pagato resta solo la differenza di {money(COURSE_MEMBERSHIP_FEE - EVENT_MEMBERSHIP_FEE)}.</p>
              </div>
              <div className="atleti-membership-card__amount">
                <span>Pagato</span><strong>{money(selectedMembershipFee.paid_amount)}</strong>
                <small>{selectedMembershipFee.remaining > 0 ? `Residuo ${money(selectedMembershipFee.remaining)}` : 'Saldo completo'}</small>
              </div>
              {canEdit ? <div className="atleti-membership-actions">
                <button
                  type="button"
                  aria-pressed={selectedMembershipChoice === 'unpaid'}
                  disabled={membershipFeeMutation.isPending}
                  className={`atleti-membership-action is-unpaid ${selectedMembershipChoice === 'unpaid' ? 'is-selected' : ''}`}
                  onClick={() => membershipFeeMutation.mutate({ studentId: selected.id, paidAmount: 0, source: 'segreteria' })}
                >
                  {selectedMembershipChoice === 'unpaid' ? <CheckCircle2 size={15} /> : null} Non pagata
                </button>
                <button
                  type="button"
                  aria-pressed={selectedMembershipChoice === 'event'}
                  disabled={membershipFeeMutation.isPending}
                  className={`atleti-membership-action is-event ${selectedMembershipChoice === 'event' ? 'is-selected' : ''}`}
                  onClick={() => membershipFeeMutation.mutate({ studentId: selected.id, paidAmount: EVENT_MEMBERSHIP_FEE, source: 'tesseramento_serata' })}
                >
                  {selectedMembershipChoice === 'event' ? <CheckCircle2 size={15} /> : null} Serata €3 pagata
                </button>
                <button
                  type="button"
                  aria-pressed={selectedMembershipChoice === 'paid'}
                  disabled={membershipFeeMutation.isPending}
                  className={`atleti-membership-action is-paid ${selectedMembershipChoice === 'paid' ? 'is-selected' : ''}`}
                  onClick={() => membershipFeeMutation.mutate({ studentId: selected.id, paidAmount: COURSE_MEMBERSHIP_FEE, source: 'quota_corsista', chargedMonth: membershipChargeMonth })}
                >
                  {selectedMembershipChoice === 'paid' ? <CheckCircle2 size={15} /> : null} Corsista €25 pagata
                </button>
                <small className="atleti-membership-selection-note">Selezione attiva: <strong>{selectedMembershipChoice === 'paid' ? 'Corsista €25 pagata' : selectedMembershipChoice === 'event' ? 'Serata €3 pagata' : 'Non pagata'}</strong></small>
              </div> : null}
              {membershipFeeMutation.error ? <p className="form-error atleti-membership-error">{membershipFeeMutation.error.message}</p> : null}
            </div> : null}

            <div className="atleti-assignment-card">
              <div className="atleti-assignment-head">
                <div>
                  <div className="dashboard-hero__eyebrow">Assegnazione corsi</div>
                  <h3>Collega un nuovo corso</h3>
                  <p>Seleziona i corsi: Nova applica automaticamente il listino corretto in Pagamenti. L’importo resta comunque modificabile al momento dell’incasso.</p>
                </div>
                <Sparkles size={24} />
              </div>

              {canEdit ? (
                <form className="atleti-course-form" onSubmit={addSelectedCourse}>
                  <label>
                    <span>Corso</span>
                    <select value={selectedCourseId} onChange={(e) => setSelectedCourseId(e.target.value)}>
                      <option value="">Seleziona corso</option>
                      {availableCourses.map((course) => <option value={course.id} key={course.id}>{course.nome} {course.livello ? `· ${course.livello}` : ''}</option>)}
                    </select>
                  </label>
                  <div className="atleti-auto-price-hint">
                    <Sparkles size={18} />
                    <div><strong>Prezzo automatico</strong><small>1 corso, Country, combinazione Bachata + Salsa, 2 corsi Special, 3 corsi o All You Can Dance.</small></div>
                  </div>
                  <button className="topbar__button topbar__button--primary atleti-add-course-btn" disabled={!selectedCourseId || addCourseMutation.isPending}>
                    <Plus size={17} /> {addCourseMutation.isPending ? 'Aggiungo…' : 'Aggiungi corso'}
                  </button>
                </form>
              ) : (
                <p className="muted-text">Non hai i permessi per modificare i corsi collegati.</p>
              )}

              {courseFeedback ? <p className="info-box" role="status">{courseFeedback}</p> : null}
              {addCourseMutation.error ? <p className="form-error">{addCourseMutation.error.message}</p> : null}
              {removeCourseMutation.error ? <p className="form-error">{removeCourseMutation.error.message}</p> : null}
            </div>

            <div className="atleti-linked-courses-card">
              <div className="atleti-linked-courses-head">
                <div>
                  <h3>Corsi collegati</h3>
                  <p>Consulta anche un mese passato per terminare retroattivamente un corso, senza perdere i pagamenti incassati.</p>
                  <label className="atleti-course-effective-month">
                    Mese da controllare / decorrenza delle rimozioni
                    <input type="month" value={courseEffectiveMonth} onChange={(event) => setCourseEffectiveMonth(event.target.value || currentMonth)} />
                  </label>
                </div>
                <span className="nova-pill nova-pill--neutral">{activeEnrollments.length} totali</span>
              </div>

              {detailsQuery.isLoading ? <p>Caricamento corsi collegati…</p> : null}
              {activeEnrollments.length === 0 && !detailsQuery.isLoading ? (
                <div className="atleti-empty-courses">
                  <BookOpenCheck size={28} />
                  <strong>Nessun corso collegato</strong>
                  <p>Seleziona un corso dal box sopra per creare il pacchetto del corsista.</p>
                </div>
              ) : null}

              <div className="atleti-linked-course-list">
                {activeEnrollments.map((item) => (
                  <div className="atleti-linked-course-row" key={item.id}>
                    <div className="atleti-linked-course-main">
                      <span className="atleti-linked-course-dot" />
                      <div>
                        <strong>{item.corsi?.nome || 'Corso'}</strong>
                        <small>{item.corsi?.livello || 'Livello non impostato'} · incluso nel pacchetto calcolato automaticamente</small>
                        {item.corsi?.giorno_settimana || item.corsi?.ora_inizio ? (
                          <small>{item.corsi?.giorno_settimana || 'Giorno non impostato'} {item.corsi?.ora_inizio || ''}{item.corsi?.ora_fine ? ` - ${item.corsi.ora_fine}` : ''}</small>
                        ) : null}
                      </div>
                    </div>
                    {canEdit ? <button className="payments-icon-btn danger atleti-remove-course-btn" onClick={() => confirmCourseRemoval(item)} title={`Termina corso da ${courseEffectiveMonth}`} disabled={removeCourseMutation.isPending}><Trash2 size={15} /></button> : null}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  )
}
