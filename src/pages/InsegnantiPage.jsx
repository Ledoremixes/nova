import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BookOpenCheck,
  CalendarDays,
  Clock3,
  Download,
  Euro,
  FileText,
  GraduationCap,
  IdCard,
  Landmark,
  Link2,
  Mail,
  Pencil,
  Phone,
  Save,
  Search,
  Trash2,
  UserRound,
  X,
} from 'lucide-react'
import { useAuth } from '../context/authContext'
import {
  assignCourseToTeacher,
  createOrchideaTeacher,
  deleteOrchideaTeacher,
  fetchOrchideaCourses,
  fetchOrchideaTeachers,
  removeCourseTeacher,
  updateCourseTeacherPercentage,
  updateOrchideaTeacher,
} from '../api/orchideaEntities'
import { generateTeacherContractPdf } from '../utils/teacherContractPdf'
import SignedContractsPanel from '../components/staff/SignedContractsPanel'
import { allocatePaidTeacherCourses, loadTeacherMonth, managePaidTeacherQuote } from '../lib/teacherCompensationSync'
import './teacher-management.css'
import { supabase } from '../api/supabase'

const CONTRACT_DEFAULTS_KEY = 'nova.teacherContractDefaults.v2'

const emptyForm = {
  full_name: '',
  email: '',
  phone: '',
  bio: '',
  coursesText: '',
  photo_url: '',
  payment_type: 'percentuale',
  fixed_monthly_compensation: '',
  percentage_compensation: '',
  hourly_rate: '',
  active: true,
  tax_code: '',
  birth_date: '',
  birth_place: '',
  birth_province: '',
  residence_city: '',
  residence_province: '',
  residence_address: '',
  residence_postal_code: '',
  iban: '',
  bank_account_holder: '',
  contract_start_date: '2026-09-07',
  contract_end_date: '2027-06-30',
  contract_role: 'Istruttore/Allenatore',
  contract_discipline: '',
  contract_duties: 'Lezioni, preparazione tecnica e coreografica, assistenza agli allievi e attività connesse.',
  contract_venue: 'Club Orchidea ASD - Via Giuseppe Ungaretti 34, Saronno (VA)',
  contract_days_turns: '',
  contract_time_slots: '',
  contract_estimated_hours: '',
  contract_notice_days: 15,
  contract_compensation_frequency: 'mensile',
  contract_compensation_tax: 'lordo',
  contract_compensation_description: '',
  contract_signing_place: 'Saronno',
  contract_competent_court: '',
}

const organizationDefaults = {
  organization_name: 'Club Orchidea ASD',
  organization_address: 'Via Giuseppe Ungaretti 34',
  organization_city: 'Saronno (VA)',
  organization_tax_code: '14275140961',
  organization_rasd: '31102195',
  organization_affiliation: 'OPES',
  organization_representative: 'Manuel Ledonne',
  start_date: '2026-09-07',
  end_date: '2027-06-30',
  signing_place: 'Saronno',
}

function readContractDefaults() {
  try {
    const stored = JSON.parse(localStorage.getItem(CONTRACT_DEFAULTS_KEY) || '{}')
    return { ...organizationDefaults, ...stored }
  } catch {
    return organizationDefaults
  }
}

function saveContractDefaults(form) {
  const payload = {
    organization_name: form.organization_name,
    organization_address: form.organization_address,
    organization_city: form.organization_city,
    organization_tax_code: form.organization_tax_code,
    organization_rasd: form.organization_rasd,
    organization_affiliation: form.organization_affiliation,
    organization_representative: form.organization_representative,
    start_date: form.start_date,
    end_date: form.end_date,
    signing_place: form.signing_place,
  }
  localStorage.setItem(CONTRACT_DEFAULTS_KEY, JSON.stringify(payload))
}

function initials(name) {
  return String(name || '?').split(' ').filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase()
}

function money(value) {
  return new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' }).format(Number(value || 0))
}

function norm(value) {
  return String(value || '').trim().toLowerCase()
}

function humanDate(value) {
  if (!value) return 'Non indicata'
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00`)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString('it-IT')
}

function teacherPaymentSummary(row) {
  if (row.payment_type === 'fisso') return `Fisso mensile ${money(row.fixed_monthly_compensation)}`
  if (row.payment_type === 'orario') return `${Number(row.hourly_rate || 0)} €/h`
  return `${row.percentage_compensation || 0}% sulle quote pagate`
}

function teacherToForm(row = {}) {
  return {
    ...emptyForm,
    full_name: row.full_name || '',
    email: row.email || '',
    phone: row.phone || '',
    bio: row.bio || '',
    coursesText: Array.isArray(row.courses) ? row.courses.join(', ') : '',
    photo_url: row.photo_url || '',
    payment_type: row.payment_type || 'percentuale',
    fixed_monthly_compensation: row.fixed_monthly_compensation ?? '',
    percentage_compensation: row.percentage_compensation ?? '',
    hourly_rate: row.hourly_rate ?? '',
    active: row.active !== false,
    tax_code: row.tax_code || '',
    birth_date: row.birth_date || '',
    birth_place: row.birth_place || '',
    birth_province: row.birth_province || '',
    residence_city: row.residence_city || '',
    residence_province: row.residence_province || '',
    residence_address: row.residence_address || '',
    residence_postal_code: row.residence_postal_code || '',
    iban: row.iban || '',
    bank_account_holder: row.bank_account_holder || row.full_name || '',
    contract_start_date: row.contract_start_date || emptyForm.contract_start_date,
    contract_end_date: row.contract_end_date || emptyForm.contract_end_date,
    contract_role: row.contract_role || emptyForm.contract_role,
    contract_discipline: row.contract_discipline || '',
    contract_duties: row.contract_duties || emptyForm.contract_duties,
    contract_venue: row.contract_venue || emptyForm.contract_venue,
    contract_days_turns: row.contract_days_turns || '',
    contract_time_slots: row.contract_time_slots || '',
    contract_estimated_hours: row.contract_estimated_hours || '',
    contract_notice_days: row.contract_notice_days ?? 15,
    contract_compensation_frequency: row.contract_compensation_frequency || 'mensile',
    contract_compensation_tax: row.contract_compensation_tax || 'lordo',
    contract_compensation_description: row.contract_compensation_description || '',
    contract_signing_place: row.contract_signing_place || 'Saronno',
    contract_competent_court: row.contract_competent_court || '',
  }
}

function courseScheduleSummary(assigned = []) {
  const days = [...new Set(assigned.map((course) => course.giorno_settimana).filter(Boolean))]
  const times = [...new Set(assigned.map((course) => {
    const start = String(course.ora_inizio || '').slice(0, 5)
    const end = String(course.ora_fine || '').slice(0, 5)
    return start && end ? `${start}-${end}` : start || end
  }).filter(Boolean))]
  return { days: days.join(', '), times: times.join(', ') }
}

function disciplineSummary(assigned = []) {
  const disciplines = [...new Set(assigned.map((course) => course.disciplina || course.nome).filter(Boolean))]
  return disciplines.join(', ')
}

function contractFormForTeacher(row, assigned = []) {
  const defaults = readContractDefaults()
  const schedule = courseScheduleSummary(assigned)
  return {
    organization_name: defaults.organization_name,
    organization_address: defaults.organization_address,
    organization_city: defaults.organization_city,
    organization_tax_code: defaults.organization_tax_code,
    organization_rasd: defaults.organization_rasd,
    organization_affiliation: defaults.organization_affiliation,
    organization_representative: defaults.organization_representative,
    full_name: row.full_name || '',
    email: row.email || '',
    phone: row.phone || '',
    tax_code: row.tax_code || '',
    birth_date: row.birth_date || '',
    birth_place: row.birth_place || '',
    birth_province: row.birth_province || '',
    residence_city: row.residence_city || '',
    residence_province: row.residence_province || '',
    residence_address: row.residence_address || '',
    residence_postal_code: row.residence_postal_code || '',
    iban: row.iban || '',
    bank_account_holder: row.bank_account_holder || row.full_name || '',
    start_date: row.contract_start_date || defaults.start_date,
    end_date: row.contract_end_date || defaults.end_date,
    role: row.contract_role || 'Istruttore/Allenatore',
    discipline: row.contract_discipline || disciplineSummary(assigned),
    duties: row.contract_duties || emptyForm.contract_duties,
    venue: row.contract_venue || emptyForm.contract_venue,
    days_turns: row.contract_days_turns || schedule.days,
    time_slots: row.contract_time_slots || schedule.times,
    estimated_hours: row.contract_estimated_hours || '',
    notice_days: row.contract_notice_days ?? 15,
    compensation_frequency: row.contract_compensation_frequency || 'mensile',
    compensation_tax: row.contract_compensation_tax || 'lordo',
    compensation_description: row.contract_compensation_description || '',
    signing_place: row.contract_signing_place || defaults.signing_place,
    signing_date: new Date().toISOString().slice(0, 10),
    competent_court: row.contract_competent_court || '',
  }
}

function payloadFromContract(row, contract) {
  return {
    ...teacherToForm(row),
    full_name: contract.full_name,
    email: contract.email,
    phone: contract.phone,
    tax_code: contract.tax_code,
    birth_date: contract.birth_date,
    birth_place: contract.birth_place,
    birth_province: contract.birth_province,
    residence_city: contract.residence_city,
    residence_province: contract.residence_province,
    residence_address: contract.residence_address,
    residence_postal_code: contract.residence_postal_code,
    iban: contract.iban,
    bank_account_holder: contract.bank_account_holder,
    contract_start_date: contract.start_date,
    contract_end_date: contract.end_date,
    contract_role: contract.role,
    contract_discipline: contract.discipline,
    contract_duties: contract.duties,
    contract_venue: contract.venue,
    contract_days_turns: contract.days_turns,
    contract_time_slots: contract.time_slots,
    contract_estimated_hours: contract.estimated_hours,
    contract_notice_days: contract.notice_days,
    contract_compensation_frequency: contract.compensation_frequency,
    contract_compensation_tax: contract.compensation_tax,
    contract_compensation_description: contract.compensation_description,
    contract_signing_place: contract.signing_place,
    contract_competent_court: contract.competent_court,
  }
}

const currentMonth = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }).slice(0, 7)

export default function InsegnantiPage() {
  const { role } = useAuth()
  const isAdmin = role === 'admin'
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [historySyncState, setHistorySyncState] = useState('') 
  const [historySyncBusy, setHistorySyncBusy] = useState(false)
  const [month, setMonth] = useState(currentMonth)
  const [isOpen, setIsOpen] = useState(false)
  const [editing, setEditing] = useState(null)
  const [selectedTeacher, setSelectedTeacher] = useState(null)
  const [courseToAssign, setCourseToAssign] = useState('')
  const [form, setForm] = useState(emptyForm)
  const [contractTeacher, setContractTeacher] = useState(null)
  const [contractForm, setContractForm] = useState(null)
  const [allocatingPayment, setAllocatingPayment] = useState(null)
  const [allocationSelection, setAllocationSelection] = useState([])

  const teachersQuery = useQuery({
    queryKey: ['orchidea-teachers', search],
    queryFn: () => fetchOrchideaTeachers({ search }),
  })

  const coursesQuery = useQuery({
    queryKey: ['orchidea-courses-for-teachers'],
    queryFn: fetchOrchideaCourses,
  })

  // Un riepilogo per mese, indipendente dalla ricerca. Lo storico già
  // pubblicato si ricalcola soltanto su richiesta dell'amministratore.
  const current = month === currentMonth()
  const monthQuery = useQuery({
    queryKey: ['nova-teacher-month', month, isAdmin],
    queryFn: () => loadTeacherMonth({ supabase, month, sync: isAdmin && current }),
    enabled: !!month && !!role,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchInterval: current ? 60000 : false,
    retry: 1,
  })
  const allocate = useMutation({
    mutationFn: ({ paymentId, courseIds }) => allocatePaidTeacherCourses({ supabase, month, paymentId, courseIds }),
    onSuccess: data => { queryClient.setQueryData(['nova-teacher-month', data.month, true], data); setAllocatingPayment(null); setAllocationSelection([]) },
  })
  const quoteMutation = useMutation({
    mutationFn: ({ paymentId, action }) => managePaidTeacherQuote({ supabase, month, paymentId, action }),
    onSuccess: data => queryClient.setQueryData(['nova-teacher-month', data.month, true], data),
  })
  const recalculate = useMutation({
    mutationFn: target => loadTeacherMonth({ supabase, month: target, sync: true }),
    onSuccess: data => queryClient.setQueryData(['nova-teacher-month', data.month, true], data),
  })
  const updating = monthQuery.isFetching || recalculate.isPending || allocate.isPending || quoteMutation.isPending || historySyncBusy
  const failure = monthQuery.error || (recalculate.variables === month && recalculate.error)
  const published = !failure && monthQuery.data?.month === month ? monthQuery.data : null
  const payouts = published?.payouts || []
  const byId = new Map(payouts.map(p => [p.teacher_id, p]))
  const totalPayouts = payouts.reduce((sum, item) => sum + item.total, 0)
  const syncTime = payouts[0]?.synced_at && new Date(payouts[0].synced_at).toLocaleString('it-IT', { timeZone: 'Europe/Rome' })
  const amountLabel = payout => monthQuery.isLoading || recalculate.isPending ? 'Calcolo…'
    : payout ? money(payout.total) : 'Non disponibile'

  const createMutation = useMutation({
    mutationFn: createOrchideaTeacher,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['orchidea-teachers'] })
      queryClient.invalidateQueries({ queryKey: ['nova-teacher-month'] })
      closeModal()
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ row, payload }) => updateOrchideaTeacher(row, payload),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ['orchidea-teachers'] })
      queryClient.invalidateQueries({ queryKey: ['nova-teacher-month'] })
      if (selectedTeacher?.id === updated.id) setSelectedTeacher(updated)
      closeModal()
    },
  })

  const deleteMutation = useMutation({
    mutationFn: deleteOrchideaTeacher,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['orchidea-teachers'] })
      queryClient.invalidateQueries({ queryKey: ['nova-teacher-month'] })
      setSelectedTeacher(null)
    },
  })

  const assignCourseMutation = useMutation({
    mutationFn: assignCourseToTeacher,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['orchidea-courses-for-teachers'] })
      queryClient.invalidateQueries({ queryKey: ['orchidea-allievi-payments'] })
      queryClient.invalidateQueries({ queryKey: ['nova-teacher-month'] })
      setCourseToAssign('')
    },
  })

  const removeCourseTeacherMutation = useMutation({
    mutationFn: removeCourseTeacher,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['orchidea-courses-for-teachers'] })
      queryClient.invalidateQueries({ queryKey: ['orchidea-allievi-payments'] })
      queryClient.invalidateQueries({ queryKey: ['nova-teacher-month'] })
    },
  })


  const updateCourseTeacherPercentageMutation = useMutation({
    mutationFn: updateCourseTeacherPercentage,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['orchidea-courses-for-teachers'] })
      queryClient.invalidateQueries({ queryKey: ['orchidea-allievi-payments'] })
      queryClient.invalidateQueries({ queryKey: ['nova-teacher-month'] })
    },
  })

  const teachers = teachersQuery.data || []
  const courses = useMemo(() => coursesQuery.data || [], [coursesQuery.data])
  async function syncLast12Months() {
    if (!isAdmin || updating) return
    if (!window.confirm('Ricalcolare e pubblicare gli ultimi 12 mesi con le assegnazioni attuali? I riepiloghi precedenti saranno sostituiti.')) return
    setHistorySyncBusy(true)
    setHistorySyncState('Preparo lo storico compensi Nova…')
    try {
      const today = new Date()
      const currentMonthDate = new Date(today.getFullYear(), today.getMonth(), 1)
      for (let i = 0; i < 12; i++) {
        const date = new Date(currentMonthDate.getFullYear(), currentMonthDate.getMonth() - i, 1)
        const targetMonth = date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0')
        setHistorySyncState('Sincronizzo ' + targetMonth + ' (' + (i + 1) + '/12)…')
        await recalculate.mutateAsync(targetMonth)
      }
      setHistorySyncState('Ultimi 12 mesi sincronizzati con l’app insegnanti.')
    } catch (error) {
      setHistorySyncState('Sincronizzazione interrotta: ' + (error?.message || 'errore sconosciuto'))
    } finally {
      setHistorySyncBusy(false)
    }
  }

  function teacherCourses(row) {
    const key = norm(row?.full_name)
    if (!key) return []
    return courses.filter((course) => (course.teachers || []).some((teacher) => norm(teacher.full_name) === key || String(teacher.id) === String(row.id)))
  }

  function availableCoursesFor(row) {
    const key = norm(row?.full_name)
    return courses.filter((course) => !(course.teachers || []).some((teacher) => norm(teacher.full_name) === key || String(teacher.id) === String(row.id)))
  }


  function teacherLinkForCourse(course, row) {
    const key = norm(row?.full_name)
    return (course?.teachers || []).find((teacher) => norm(teacher.full_name) === key || String(teacher.id) === String(row?.id)) || null
  }

  function saveCoursePercentage(event, course) {
    event.preventDefault()
    if (!selectedTeacher?.id || !course?.id) return
    const formData = new FormData(event.currentTarget)
    const percentage = String(formData.get('percentage') ?? '').trim()
    updateCourseTeacherPercentageMutation.mutate({
      courseId: course.id,
      teacherId: selectedTeacher.id,
      percentage,
    })
  }

  function openCreate() {
    setEditing(null)
    setForm(emptyForm)
    setIsOpen(true)
  }

  function openEdit(row) {
    setEditing(row)
    setForm(teacherToForm(row))
    setIsOpen(true)
  }

  function closeModal() {
    setIsOpen(false)
    setEditing(null)
    setForm(emptyForm)
  }

  function submit(e) {
    e.preventDefault()
    if (editing) updateMutation.mutate({ row: editing, payload: form })
    else createMutation.mutate(form)
  }

  function remove(row) {
    if (!window.confirm(`Eliminare ${row.full_name}?`)) return
    deleteMutation.mutate(row)
  }

  function assignSelectedCourse(e) {
    e.preventDefault()
    if (!selectedTeacher?.full_name || !courseToAssign) return
    assignCourseMutation.mutate({
      courseId: courseToAssign,
      teacherId: selectedTeacher.id,
      teacherName: selectedTeacher.full_name,
    })
  }

  function openContract(row) {
    if (!isAdmin) return
    const assigned = teacherCourses(row)
    setSelectedTeacher(null)
    setContractTeacher(row)
    setContractForm(contractFormForTeacher(row, assigned))
  }

  function closeContract() {
    setContractTeacher(null)
    setContractForm(null)
  }

  const contractMutation = useMutation({
    mutationFn: async () => {
      if (!contractTeacher || !contractForm) throw new Error('Insegnante non selezionato.')
      if (!contractForm.start_date || !contractForm.end_date) throw new Error('Inserisci data di inizio e fine contratto.')
      if (contractForm.end_date < contractForm.start_date) throw new Error('La data di fine deve essere successiva alla data di inizio.')
      if (!contractForm.full_name.trim()) throw new Error('Il nome dell’insegnante è obbligatorio.')
      if (!contractForm.tax_code.trim()) throw new Error('Inserisci il codice fiscale prima di generare il contratto.')
      if (!contractForm.residence_city.trim() || !contractForm.residence_address.trim()) throw new Error('Inserisci comune e indirizzo di residenza.')

      const assigned = teacherCourses(contractTeacher)
      const updated = await updateOrchideaTeacher(contractTeacher, payloadFromContract(contractTeacher, contractForm))
      saveContractDefaults(contractForm)
      await generateTeacherContractPdf({ teacher: updated, contract: contractForm, courses: assigned })
      return updated
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['orchidea-teachers'] })
      queryClient.invalidateQueries({ queryKey: ['nova-teacher-month'] })
      closeContract()
    },
  })

  const totalAssignedLinks = useMemo(() => courses.reduce((sum, course) => sum + (course.teachers?.length || 0), 0), [courses])

  return (
    <section className="page teachers-page">
      <div className="dashboard-hero">
        <div>
          <div className="dashboard-hero__eyebrow">Staff didattico</div>
          <h2 className="dashboard-hero__title">Insegnanti</h2>
          <p className="dashboard-hero__text">Associa ogni corso a uno o più insegnanti, conserva l’anagrafica fiscale e genera il contratto Co.Co.Co. pronto da stampare.</p>
        </div>
        <div className="teacher-month-filter">
          <label>Mese compensi<input type="month" value={month} disabled={historySyncBusy} onChange={(e) => { recalculate.reset(); setMonth(e.target.value) }} /></label>
          {isAdmin ? <button className="topbar__button topbar__button--primary" onClick={openCreate}>Nuovo insegnante</button> : null}
        </div>
      </div>

      <div className="stats-grid">
        <div className="page-card tesserati-stat-card"><span>Totale insegnanti</span><strong>{teachers.length}</strong></div>
        <div className="page-card tesserati-stat-card"><span>Attivi</span><strong>{teachers.filter((t) => t.active !== false).length}</strong></div>
        <div className="page-card tesserati-stat-card"><span>Assegnazioni corsi</span><strong>{totalAssignedLinks}</strong></div>
        <div className="page-card tesserati-stat-card"><span>Compensi mese</span><strong>{amountLabel(payouts.length ? { total: totalPayouts } : null)}</strong></div>
      </div>

      <div className="page-card">
        <div className="toolbar">
          <div className="teacher-page-search"><Search size={18} /><input className="searchInput" placeholder="Cerca per nome, email o corso…" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        </div>
        {teachersQuery.isLoading ? <p>Caricamento insegnanti…</p> : null}
        {teachersQuery.error ? <p className="form-error">Errore: {teachersQuery.error.message}</p> : null}
        {coursesQuery.error ? <p className="form-error">Errore corsi: {coursesQuery.error.message}</p> : null}
        <div className="page-card" role="status" style={{ marginBottom: 12, padding: '10px 16px' }}>
          <strong>{updating ? 'Aggiornamento compensi…' : failure ? 'Compensi non verificati' :
            syncTime ? 'Riepilogo condiviso con l’app · ' + syncTime : 'Nessun riepilogo pubblicato per il mese'}</strong>
          {failure && <p className="form-error">{failure.message}</p>}
          {published?.retained > 0 && <p>Quote già incassate riconosciute dopo la cessazione · {published.retained}</p>}
          {published?.pending?.length > 0 && <div className="teacher-unmatched"><div><strong>Quote pagate da attribuire · {published.pending.length}</strong><span>Attribuisci i corsi per calcolare i compensi. Se la quota non deve essere conteggiata, puoi escluderla qui; resta nello storico pagamenti.</span></div>{quoteMutation.error && <p className="form-error" role="alert">{quoteMutation.error.message}</p>}{published.pending.map(item => <article key={item.payment_id}><div><strong>{item.nome} {item.cognome}</strong><span>{item.pacchetto} · {money(item.importo)} · {item.corsi_richiesti} {item.corsi_richiesti === 1 ? 'corso' : 'corsi'}</span></div>{isAdmin && <div className="teacher-quote-actions"><button type="button" className="actionBtn actionBtn--primary" disabled={quoteMutation.isPending} onClick={() => { setAllocatingPayment(item); setAllocationSelection([]); allocate.reset() }}>Attribuisci corsi</button><button type="button" className="actionBtn actionBtn--quiet" disabled={quoteMutation.isPending} onClick={() => quoteMutation.mutate({paymentId:item.payment_id,action:'exclude'})}>Rimuovi dalla lista</button></div>}</article>)}</div>}
          {published?.excluded?.length > 0 && <div className="teacher-unmatched teacher-unmatched--excluded"><div><strong>Quote escluse dai compensi · {published.excluded.length}</strong><span>Queste quote sono ancora registrate nei pagamenti. Puoi reinserirle nell’elenco per attribuirle ai corsi.</span></div>{quoteMutation.error && <p className="form-error" role="alert">{quoteMutation.error.message}</p>}{published.excluded.map(item => <article key={item.payment_id}><div><strong>{item.nome} {item.cognome}</strong><span>{item.pacchetto} · {money(item.importo)}</span></div>{isAdmin && <button type="button" className="actionBtn actionBtn--restore" disabled={quoteMutation.isPending} onClick={() => quoteMutation.mutate({paymentId:item.payment_id,action:'restore'})}>Ripristina quota</button>}</article>)}</div>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            <button type="button" className="actionBtn" disabled={updating || !month}
              onClick={() => { recalculate.reset(); if (isAdmin && !current) recalculate.mutate(month); else monthQuery.refetch() }}>
              {isAdmin ? 'Ricalcola e sincronizza il mese' : 'Aggiorna'}
            </button>
            {isAdmin && <button type="button" className="actionBtn" disabled={updating}
              onClick={syncLast12Months}>Sincronizza gli ultimi 12 mesi</button>}
          </div>
          {historySyncState && <small style={{ display: 'block' }}>{historySyncState}</small>}
        </div>

        <div className="cardsGrid teacher-card-grid">
          {teachers.map((row) => {
            const assigned = teacherCourses(row)
            const payout = byId.get(row.id)
            return (
              <article className="page-card teacher-profile-card" key={`${row._table}-${row.id}`}>
                <div className="teacher-profile-head">
                  {row.photo_url ? <img className="teacherAvatar teacherAvatar--large" src={row.photo_url} alt={row.full_name} /> : <div className="teacherAvatar teacherAvatar--large teacherAvatar--placeholder">{initials(row.full_name)}</div>}
                  <div className="teacher-profile-identity">
                    <div className="teacher-name-row">
                      <h3>{row.full_name}</h3>
                      <span className={row.active !== false ? 'nova-pill nova-pill--ok' : 'nova-pill nova-pill--neutral'}>{row.active !== false ? 'Attivo' : 'Non attivo'}</span>
                    </div>
                    <p>{row.bio || 'Nessuna bio inserita.'}</p>
                  </div>
                </div>

                <div className="teacher-compensation-rule">
                  <span>Regola compenso</span>
                  <strong>{teacherPaymentSummary(row)}</strong>
                </div>

                <div className="teacher-payout-card-inline">
                  <Euro size={18} />
                  <div>
                    <span>Da pagare nel mese</span>
                    <strong>{amountLabel(payout)}</strong>
                    <small>{payout?.students_count != null ? payout.students_count + ' corsisti paganti · ' : ''}{assigned.length} corsi assegnati</small>
                  </div>
                </div>

                <div className="teacher-contact-grid">
                  <div><Mail size={16} /><span><strong>Email</strong><em>{row.email || 'Non indicata'}</em></span></div>
                  <div><Phone size={16} /><span><strong>Telefono</strong><em>{row.phone || 'Non indicato'}</em></span></div>
                </div>

                {isAdmin ? (
                  <div className="teacher-admin-status">
                    <IdCard size={15} />
                    <span>{row.tax_code ? `CF ${row.tax_code}` : 'Anagrafica fiscale da completare'}</span>
                  </div>
                ) : null}

                <div className="teacher-courses-preview">
                  <div className="teacher-courses-preview__head"><span>Corsi assegnati</span><strong>{assigned.length}</strong></div>
                  <div className="tagWrap">
                    {assigned.length ? assigned.slice(0, 4).map((course) => <span className="status-badge" key={course.id}>{course.nome}</span>) : <span className="simple-list__meta">Nessun corso assegnato</span>}
                    {assigned.length > 4 ? <span className="teacher-more-courses">+{assigned.length - 4} altri</span> : null}
                  </div>
                </div>

                <div className={`rowActions teacher-card-actions ${isAdmin ? 'teacher-card-actions--admin' : ''}`}>
                  <button className="actionBtn actionBtn--primary" onClick={() => { setSelectedTeacher(row); setCourseToAssign('') }}><GraduationCap size={15} /> Apri scheda</button>
                  {isAdmin ? <button className="actionBtn" onClick={() => openEdit(row)}><Pencil size={15} /> Modifica</button> : null}
                  {isAdmin ? <button className="actionBtn teacher-contract-quick" onClick={() => openContract(row)}><FileText size={15} /> Contratto</button> : null}
                  {isAdmin ? <button className="actionBtn actionBtn--danger" aria-label={`Elimina ${row.full_name}`} onClick={() => remove(row)}><Trash2 size={15} /></button> : null}
                </div>
              </article>
            )
          })}
        </div>
      </div>

      {allocatingPayment ? (<div className="modalOverlay" onClick={() => setAllocatingPayment(null)}><div className="modalCard teacher-allocation-modal" onClick={e => e.stopPropagation()}><div className="teacher-detail-hero"><div><span className="eyebrow">Quota incassata · {money(allocatingPayment.importo)}</span><h2>{allocatingPayment.nome} {allocatingPayment.cognome}</h2><p>{allocatingPayment.pacchetto}. Seleziona {allocatingPayment.corsi_richiesti} cors{allocatingPayment.corsi_richiesti === 1 ? 'o' : 'i'} inclus{allocatingPayment.corsi_richiesti === 1 ? 'o' : 'i'} nella quota.</p></div><button type="button" className="actionBtn" onClick={() => setAllocatingPayment(null)}>Chiudi</button></div><div className="teacher-allocation-options">{allocatingPayment.options.map(course => <label key={course.id}><input type="checkbox" checked={allocationSelection.includes(course.id)} onChange={e => setAllocationSelection(current => e.target.checked ? [...current,course.id] : current.filter(id => id !== course.id))}/><span><strong>{course.nome}</strong><small>{course.livello} · {course.insegnanti.join(', ') || 'Nessun insegnante assegnato'}</small></span></label>)}</div>{allocate.error && <p className="form-error">{allocate.error.message}</p>}<div className="teacher-allocation-actions"><span>{allocationSelection.length} di {allocatingPayment.corsi_richiesti} selezionati</span><button type="button" className="actionBtn" onClick={() => setAllocatingPayment(null)}>Annulla</button><button type="button" className="actionBtn actionBtn--primary" disabled={allocationSelection.length !== allocatingPayment.corsi_richiesti || allocate.isPending} onClick={() => allocate.mutate({paymentId:allocatingPayment.payment_id,courseIds:allocationSelection})}>{allocate.isPending ? 'Salvo…' : 'Attribuisci e aggiorna compensi'}</button></div></div></div>) : null}

      {selectedTeacher ? (
        <div className="modalOverlay" onClick={() => setSelectedTeacher(null)}>
          <div className="modalCard teacher-detail-modal" onClick={(e) => e.stopPropagation()}>
            <div className="teacher-detail-hero">
              <div className="teacher-detail-hero__main">
                {selectedTeacher.photo_url ? (
                  <img className="teacherAvatar teacherAvatar--xl" src={selectedTeacher.photo_url} alt={selectedTeacher.full_name} />
                ) : (
                  <div className="teacherAvatar teacherAvatar--xl teacherAvatar--placeholder">{initials(selectedTeacher.full_name)}</div>
                )}
                <div className="teacher-detail-hero__content">
                  <div className="dashboard-hero__eyebrow">Scheda insegnante</div>
                  <h3>{selectedTeacher.full_name}</h3>
                  <p>Consulta dati, compensi e corsi collegati. Le informazioni fiscali sono visibili solo agli amministratori.</p>
                  <div className="teacher-detail-badges">
                    <span className="teacher-detail-badge">{teacherCourses(selectedTeacher).length} corsi assegnati</span>
                    <span className="teacher-detail-badge">{teacherPaymentSummary(selectedTeacher)}</span>
                    <span className={`teacher-detail-badge ${selectedTeacher.active === false ? 'is-off' : 'is-on'}`}>{selectedTeacher.active === false ? 'Non attivo' : 'Attivo'}</span>
                  </div>
                </div>
              </div>
              <div className="teacher-detail-actions">
                {isAdmin ? <button className="topbar__button teacher-contract-button" onClick={() => openContract(selectedTeacher)}><FileText size={16} /> Genera contratto</button> : null}
                {isAdmin ? <button className="topbar__button" onClick={() => openEdit(selectedTeacher)}><Pencil size={16} /> Modifica dati</button> : null}
                <button className="topbar__button" onClick={() => setSelectedTeacher(null)}><X size={16} /> Chiudi</button>
              </div>
            </div>

            <div className="teacher-detail-grid">
              <div className="teacher-panel teacher-overview-panel">
                <div className="teacher-panel-title teacher-panel-title--compact"><IdCard size={22} /><div><h3>Dati e regola compenso</h3><p>Contatti rapidi e regola base usata per il compenso.</p></div></div>
                <div className="teacher-info-cards">
                  <div className="teacher-info-card"><span>Email</span><strong>{selectedTeacher.email || '—'}</strong></div>
                  <div className="teacher-info-card"><span>Telefono</span><strong>{selectedTeacher.phone || '—'}</strong></div>
                  <div className="teacher-info-card teacher-info-card--highlight"><span>Metodo compenso</span><strong>{teacherPaymentSummary(selectedTeacher)}</strong></div>
                  <div className="teacher-info-card teacher-info-card--wide"><span>Nota</span><strong>{selectedTeacher.bio || '—'}</strong></div>
                </div>
              </div>

              <div className="teacher-panel teacher-payout-panel">
                <div className="teacher-panel-title teacher-panel-title--compact"><Clock3 size={22} /><div><h3>Compensi mese</h3><p>Riepilogo mensile pulito, senza lista allievi, basato sui pagamenti effettivamente registrati.</p></div></div>
                {(() => {
                  const payout = byId.get(selectedTeacher.id)
                  const rows = payout?.breakdown || []
                  const groupedByCourse = rows.map(item => ({
                    course_name: item.corso_nome, level: item.corso_livello, total: item.compenso,
                    attributed: item.incasso_attribuito,
                    percentLabel: item.aliquota != null ? item.aliquota + '%' : item.metodo_compenso,
                  })).sort((a, b) => b.total - a.total)
                  return (
                    <div className="teacher-payout-detail">
                      <div className="teacher-payout-total-card">
                        <span>Totale del mese</span>
                        <strong>{amountLabel(payout)}</strong>
                        <small>Calcolato sugli stessi pagamenti mostrati nella sezione Pagamenti, ripartiti sui corsi assegnati e senza includere la tessera corsista.</small>
                      </div>

                      {payout && rows.length > 0 ? (
                        <>
                          <div className="teacher-payout-stats">
                            <div className="teacher-payout-stat"><span>Incasso attribuito</span><strong>{money(payout.attributed_tuition || 0)}</strong></div>
                            <div className="teacher-payout-stat"><span>Corsi retribuiti</span><strong>{groupedByCourse.length}</strong></div>
                            <div className="teacher-payout-stat"><span>Allievi coinvolti</span><strong>{payout.students_count ?? '—'}</strong></div>
                          </div>
                          {Array.isArray(payout.warnings) && payout.warnings.length ? (
                            <div className="teacher-payout-audit-warning">
                              <strong>Controllo richiesto</strong>
                              {payout.warnings.map((warning) => <span key={warning}>{warning}</span>)}
                            </div>
                          ) : null}
                          <div className="teacher-payout-breakdown">
                            <div className="teacher-payout-breakdown__head">
                              <span>Ripartizione per corso</span>
                              <strong>{groupedByCourse.length} corsi</strong>
                            </div>
                            <div className="teacher-payout-breakdown__list">
                              {groupedByCourse.map((item) => (
                                <div className="teacher-payout-breakdown__row" key={item.course_name + '/' + item.level}>
                                  <div>
                                    <em>{item.course_name}</em>
                                    <small>Incasso attribuito {money(item.attributed)} · {item.percentLabel}</small>
                                  </div>
                                  <strong>{money(item.total)}</strong>
                                </div>
                              ))}
                            </div>
                          </div>
                        </>
                      ) : null}

                      {!payout ? <small>Riepilogo non disponibile.</small> : rows.length === 0 ? <small>Nessun compenso da mostrare nel mese selezionato.</small> : null}
                    </div>
                  )
                })()}
              </div>

              {isAdmin ? (
                <div className="teacher-panel teacher-personal-panel">
                  <div className="teacher-panel-title"><UserRound size={22} /><div><h3>Anagrafica personale e fiscale</h3><p>Dati riservati agli amministratori e utilizzati per il contratto.</p></div></div>
                  <div className="teacher-personal-summary">
                    <p><strong>Codice fiscale</strong><span>{selectedTeacher.tax_code || 'Da inserire'}</span></p>
                    <p><strong>Nascita</strong><span>{selectedTeacher.birth_place || '—'} · {humanDate(selectedTeacher.birth_date)}</span></p>
                    <p><strong>Residenza</strong><span>{[selectedTeacher.residence_address, selectedTeacher.residence_postal_code, selectedTeacher.residence_city, selectedTeacher.residence_province].filter(Boolean).join(', ') || 'Da inserire'}</span></p>
                    <p><strong>IBAN</strong><span>{selectedTeacher.iban || 'Da inserire'}</span></p>
                    <p><strong>Periodo contratto</strong><span>{humanDate(selectedTeacher.contract_start_date)} - {humanDate(selectedTeacher.contract_end_date)}</span></p>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="teacher-signed-contracts-wrap">
              <SignedContractsPanel
                kind="teacher"
                source={selectedTeacher._table || 'insegnanti'}
                staffId={selectedTeacher.id}
                staffName={selectedTeacher.full_name}
                isAdmin={isAdmin}
              />
            </div>

            <div className="teacher-courses-manager">
              <div className="teacher-courses-manager__head">
                <div>
                  <div className="dashboard-hero__eyebrow">Corsi assegnati</div>
                  <h3>Collega corsi all’insegnante</h3>
                  <p>L’assegnazione è multipla: lo stesso corso può comparire anche nella scheda di altri insegnanti.</p>
                </div>
                <BookOpenCheck size={28} />
              </div>

              {isAdmin ? (
                <form className="teacher-assign-course-form" onSubmit={assignSelectedCourse}>
                  <label>
                    <span>Corso da assegnare</span>
                    <select value={courseToAssign} onChange={(e) => setCourseToAssign(e.target.value)}>
                      <option value="">Seleziona corso</option>
                      {availableCoursesFor(selectedTeacher).map((course) => (
                        <option value={course.id} key={course.id}>
                          {course.nome}{course.livello ? ` · ${course.livello}` : ''}{course.teacher_names?.length ? ` — già collegato a: ${course.teacher_names.join(', ')}` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button className="topbar__button topbar__button--primary" disabled={!courseToAssign || assignCourseMutation.isPending}>
                    <Link2 size={16} /> {assignCourseMutation.isPending ? 'Assegno…' : 'Assegna corso'}
                  </button>
                </form>
              ) : <p className="muted-text">Solo admin può assegnare o rimuovere corsi dagli insegnanti.</p>}

              {assignCourseMutation.error ? <p className="form-error">{assignCourseMutation.error.message}</p> : null}
              {removeCourseTeacherMutation.error ? <p className="form-error">{removeCourseTeacherMutation.error.message}</p> : null}
              {updateCourseTeacherPercentageMutation.error ? <p className="form-error">{updateCourseTeacherPercentageMutation.error.message}</p> : null}

              <div className="teacher-course-list">
                {teacherCourses(selectedTeacher).length === 0 ? (
                  <div className="teacher-empty-courses"><BookOpenCheck size={26} /><strong>Nessun corso assegnato</strong><p>Assegna almeno un corso per calcolare correttamente i compensi.</p></div>
                ) : teacherCourses(selectedTeacher).map((course) => {
                  const teacherLink = teacherLinkForCourse(course, selectedTeacher)
                  const coursePercent = teacherLink?.course_percentage_compensation
                  const defaultPercent = selectedTeacher.percentage_compensation ?? ''
                  return (
                    <div className="teacher-course-row teacher-course-row--compensation" key={`${selectedTeacher.id}-${course.id}`}>
                      <div className="teacher-course-row__info">
                        <strong>{course.nome}</strong>
                        <small>{course.livello || 'Livello non impostato'} · {money(course.prezzo_mensile)} prezzo originale · {course.participants_count || 0} partecipanti</small>
                        <small>Altri insegnanti collegati: {(course.teacher_names || []).filter((name) => norm(name) !== norm(selectedTeacher.full_name)).join(', ') || 'nessuno'}</small>
                      </div>

                      <div className="teacher-course-compensation">
                        <span>Percentuale su questo corso</span>
                        {isAdmin ? (
                          <form onSubmit={(event) => saveCoursePercentage(event, course)}>
                            <div className="teacher-course-percentage-input">
                              <input
                                key={`${course.id}-${coursePercent ?? 'default'}`}
                                name="percentage"
                                type="number"
                                min="0"
                                max="100"
                                step="0.01"
                                defaultValue={coursePercent ?? ''}
                                placeholder={defaultPercent !== '' ? String(defaultPercent) : '0'}
                                aria-label={`Percentuale compenso per ${course.nome}`}
                              />
                              <b>%</b>
                            </div>
                            <button className="topbar__button teacher-course-percentage-save" disabled={updateCourseTeacherPercentageMutation.isPending}>
                              <Save size={14} /> Salva
                            </button>
                          </form>
                        ) : null}
                        <small>
                          {coursePercent !== null && coursePercent !== undefined && coursePercent !== ''
                            ? `Percentuale specifica: ${coursePercent}%`
                            : `Usa la percentuale generale: ${defaultPercent || 0}%`}
                        </small>
                      </div>

                      {isAdmin ? <button className="payments-icon-btn danger" onClick={() => removeCourseTeacherMutation.mutate({ courseId: course.id, teacherId: selectedTeacher.id, teacherName: selectedTeacher.full_name })} disabled={removeCourseTeacherMutation.isPending}><Trash2 size={15} /></button> : null}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {isOpen ? (
        <div className="modalOverlay" onClick={closeModal}>
          <div className="modalCard large-modal teacher-edit-modal" onClick={(e) => e.stopPropagation()}>
            <div className="section-head"><div><h3>{editing ? 'Modifica insegnante' : 'Nuovo insegnante'}</h3><p>Salva anagrafica, residenza, dati bancari e regola di compenso. I dati fiscali sono gestibili soltanto dall’admin.</p></div></div>
            <form className="formGrid teacher-master-form" onSubmit={submit}>
              <div className="teacher-form-section-title"><UserRound size={20} /><div><strong>Dati principali</strong><span>Contatti e informazioni visibili nella scheda.</span></div></div>
              <label>Nome completo<input value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} required /></label>
              <label>Email<input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
              <label>Telefono<input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></label>
              <label>Foto URL<input value={form.photo_url} onChange={(e) => setForm({ ...form, photo_url: e.target.value })} /></label>

              <div className="teacher-form-section-title"><IdCard size={20} /><div><strong>Anagrafica fiscale</strong><span>Dati riservati usati per compilare automaticamente il contratto.</span></div></div>
              <label>Codice fiscale<input value={form.tax_code} onChange={(e) => setForm({ ...form, tax_code: e.target.value.toUpperCase() })} maxLength={16} /></label>
              <label>Data di nascita<input type="date" value={form.birth_date} onChange={(e) => setForm({ ...form, birth_date: e.target.value })} /></label>
              <label>Luogo di nascita<input value={form.birth_place} onChange={(e) => setForm({ ...form, birth_place: e.target.value })} /></label>
              <label>Provincia di nascita<input value={form.birth_province} onChange={(e) => setForm({ ...form, birth_province: e.target.value.toUpperCase() })} maxLength={2} /></label>
              <label>Comune di residenza<input value={form.residence_city} onChange={(e) => setForm({ ...form, residence_city: e.target.value })} /></label>
              <label>Provincia di residenza<input value={form.residence_province} onChange={(e) => setForm({ ...form, residence_province: e.target.value.toUpperCase() })} maxLength={2} /></label>
              <label className="formFull">Indirizzo di residenza<input value={form.residence_address} onChange={(e) => setForm({ ...form, residence_address: e.target.value })} placeholder="Via/Piazza e numero civico" /></label>
              <label>CAP<input value={form.residence_postal_code} onChange={(e) => setForm({ ...form, residence_postal_code: e.target.value })} inputMode="numeric" maxLength={5} /></label>
              <label>IBAN<input value={form.iban} onChange={(e) => setForm({ ...form, iban: e.target.value.toUpperCase() })} /></label>
              <label className="formFull">Intestatario conto<input value={form.bank_account_holder} onChange={(e) => setForm({ ...form, bank_account_holder: e.target.value })} /></label>

              <div className="teacher-form-section-title"><Euro size={20} /><div><strong>Regola compenso</strong><span>Parametri usati per il calcolo mensile e riportati nel contratto.</span></div></div>
              <label>Metodo compenso
                <select value={form.payment_type} onChange={(e) => setForm({ ...form, payment_type: e.target.value })}>
                  <option value="percentuale">Percentuale sul totale quote pagate</option>
                  <option value="fisso">Quota fissa mensile</option>
                  <option value="orario">Pagamento orario</option>
                </select>
              </label>
              <label>Quota fissa mensile €<input type="number" step="0.01" value={form.fixed_monthly_compensation} onChange={(e) => setForm({ ...form, fixed_monthly_compensation: e.target.value })} placeholder="Es. 250" /></label>
              <label>Percentuale %<input type="number" step="0.01" value={form.percentage_compensation} onChange={(e) => setForm({ ...form, percentage_compensation: e.target.value })} placeholder="Es. 20" /></label>
              <label>Tariffa oraria €<input type="number" step="0.01" value={form.hourly_rate} onChange={(e) => setForm({ ...form, hourly_rate: e.target.value })} placeholder="Es. 25" /></label>
              <label className="formFull">Note interne / bio<textarea className="formTextarea" value={form.bio} onChange={(e) => setForm({ ...form, bio: e.target.value })} /></label>
              <label className="check-card"><input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> Insegnante attivo</label>
              {(createMutation.error || updateMutation.error) ? <p className="form-error formFull">{createMutation.error?.message || updateMutation.error?.message}</p> : null}
              <div className="modalActions"><button type="button" className="topbar__button" onClick={closeModal}>Annulla</button><button className="topbar__button topbar__button--primary" disabled={createMutation.isPending || updateMutation.isPending}><Save size={16} /> {editing ? 'Salva dati' : 'Crea insegnante'}</button></div>
            </form>
          </div>
        </div>
      ) : null}

      {contractTeacher && contractForm ? (
        <div className="modalOverlay teacher-contract-overlay" onClick={closeContract}>
          <div className="modalCard teacher-contract-modal" onClick={(e) => e.stopPropagation()}>
            <div className="teacher-contract-hero">
              <div>
                <div className="dashboard-hero__eyebrow">Contratto di lavoro sportivo</div>
                <h3>Genera Co.Co.Co. - {contractTeacher.full_name}</h3>
                <p>I dati vengono salvati nella scheda insegnante e poi inseriti nel PDF con logo Orchidea.</p>
              </div>
              <button className="topbar__button" type="button" onClick={closeContract}><X size={16} /> Chiudi</button>
            </div>

            <div className="teacher-contract-warning">
              <FileText size={20} />
              <div><strong>Periodo preimpostato: 7 settembre 2026 - 30 giugno 2027.</strong><span>Il 31 giugno non esiste: Nova usa correttamente il 30 giugno. Le date restano sempre modificabili e vengono ricordate per i contratti successivi.</span></div>
            </div>

            <form className="teacher-contract-form" onSubmit={(e) => { e.preventDefault(); contractMutation.mutate() }}>
              <div className="contract-form-section">
                <div className="contract-form-section__title"><Landmark size={20} /><div><strong>Dati del committente</strong><span>Modificabili prima della generazione e memorizzati sul dispositivo.</span></div></div>
                <label>Denominazione<input value={contractForm.organization_name} onChange={(e) => setContractForm({ ...contractForm, organization_name: e.target.value })} /></label>
                <label>Legale rappresentante<input value={contractForm.organization_representative} onChange={(e) => setContractForm({ ...contractForm, organization_representative: e.target.value })} /></label>
                <label>Indirizzo<input value={contractForm.organization_address} onChange={(e) => setContractForm({ ...contractForm, organization_address: e.target.value })} /></label>
                <label>Città<input value={contractForm.organization_city} onChange={(e) => setContractForm({ ...contractForm, organization_city: e.target.value })} /></label>
                <label>C.F./P.IVA<input value={contractForm.organization_tax_code} onChange={(e) => setContractForm({ ...contractForm, organization_tax_code: e.target.value })} /></label>
                <label>Numero RASD<input value={contractForm.organization_rasd} onChange={(e) => setContractForm({ ...contractForm, organization_rasd: e.target.value })} /></label>
                <label>Affiliazione<input value={contractForm.organization_affiliation} onChange={(e) => setContractForm({ ...contractForm, organization_affiliation: e.target.value })} /></label>
              </div>

              <div className="contract-form-section">
                <div className="contract-form-section__title"><IdCard size={20} /><div><strong>Dati del collaboratore</strong><span>Vengono salvati in modo permanente nella scheda insegnante.</span></div></div>
                <label>Nome completo<input value={contractForm.full_name} onChange={(e) => setContractForm({ ...contractForm, full_name: e.target.value })} required /></label>
                <label>Codice fiscale<input value={contractForm.tax_code} onChange={(e) => setContractForm({ ...contractForm, tax_code: e.target.value.toUpperCase() })} maxLength={16} required /></label>
                <label>Email<input type="email" value={contractForm.email} onChange={(e) => setContractForm({ ...contractForm, email: e.target.value })} /></label>
                <label>Telefono<input value={contractForm.phone} onChange={(e) => setContractForm({ ...contractForm, phone: e.target.value })} /></label>
                <label>Data di nascita<input type="date" value={contractForm.birth_date} onChange={(e) => setContractForm({ ...contractForm, birth_date: e.target.value })} /></label>
                <label>Luogo di nascita<input value={contractForm.birth_place} onChange={(e) => setContractForm({ ...contractForm, birth_place: e.target.value })} /></label>
                <label>Provincia nascita<input value={contractForm.birth_province} onChange={(e) => setContractForm({ ...contractForm, birth_province: e.target.value.toUpperCase() })} maxLength={2} /></label>
                <label>Comune residenza<input value={contractForm.residence_city} onChange={(e) => setContractForm({ ...contractForm, residence_city: e.target.value })} required /></label>
                <label>Provincia residenza<input value={contractForm.residence_province} onChange={(e) => setContractForm({ ...contractForm, residence_province: e.target.value.toUpperCase() })} maxLength={2} /></label>
                <label>CAP<input value={contractForm.residence_postal_code} onChange={(e) => setContractForm({ ...contractForm, residence_postal_code: e.target.value })} maxLength={5} /></label>
                <label className="contract-span-2">Indirizzo residenza<input value={contractForm.residence_address} onChange={(e) => setContractForm({ ...contractForm, residence_address: e.target.value })} required /></label>
                <label>IBAN<input value={contractForm.iban} onChange={(e) => setContractForm({ ...contractForm, iban: e.target.value.toUpperCase() })} /></label>
                <label>Intestatario IBAN<input value={contractForm.bank_account_holder} onChange={(e) => setContractForm({ ...contractForm, bank_account_holder: e.target.value })} /></label>
              </div>

              <div className="contract-form-section">
                <div className="contract-form-section__title"><CalendarDays size={20} /><div><strong>Periodo e incarico</strong><span>Date e condizioni completamente modificabili per ogni stagione.</span></div></div>
                <label>Data inizio<input type="date" value={contractForm.start_date} onChange={(e) => setContractForm({ ...contractForm, start_date: e.target.value })} required /></label>
                <label>Data fine<input type="date" value={contractForm.end_date} onChange={(e) => setContractForm({ ...contractForm, end_date: e.target.value })} required /></label>
                <label>Ruolo<input value={contractForm.role} onChange={(e) => setContractForm({ ...contractForm, role: e.target.value })} /></label>
                <label>Disciplina<input value={contractForm.discipline} onChange={(e) => setContractForm({ ...contractForm, discipline: e.target.value })} /></label>
                <label className="contract-span-2">Sede di svolgimento<input value={contractForm.venue} onChange={(e) => setContractForm({ ...contractForm, venue: e.target.value })} /></label>
                <label className="contract-span-2">Mansioni<textarea value={contractForm.duties} onChange={(e) => setContractForm({ ...contractForm, duties: e.target.value })} /></label>
                <label>Giorni/turni<input value={contractForm.days_turns} onChange={(e) => setContractForm({ ...contractForm, days_turns: e.target.value })} /></label>
                <label>Fasce orarie<input value={contractForm.time_slots} onChange={(e) => setContractForm({ ...contractForm, time_slots: e.target.value })} /></label>
                <label>Ore stimate<input value={contractForm.estimated_hours} onChange={(e) => setContractForm({ ...contractForm, estimated_hours: e.target.value })} placeholder="Es. 8 ore settimanali" /></label>
                <label>Preavviso (giorni)<input type="number" min="0" value={contractForm.notice_days} onChange={(e) => setContractForm({ ...contractForm, notice_days: e.target.value })} /></label>
              </div>

              <div className="contract-form-section">
                <div className="contract-form-section__title"><Euro size={20} /><div><strong>Compenso e firma</strong><span>Se la descrizione resta vuota, Nova usa automaticamente il metodo di compenso della scheda.</span></div></div>
                <label>Periodicità
                  <select value={contractForm.compensation_frequency} onChange={(e) => setContractForm({ ...contractForm, compensation_frequency: e.target.value })}>
                    <option value="mensile">Mensile</option>
                    <option value="a lezione">A lezione</option>
                    <option value="a ore consuntivate">A ore consuntivate</option>
                    <option value="altro">Altro</option>
                  </select>
                </label>
                <label>Importo espresso come
                  <select value={contractForm.compensation_tax} onChange={(e) => setContractForm({ ...contractForm, compensation_tax: e.target.value })}>
                    <option value="lordo">Lordo</option>
                    <option value="netto">Netto</option>
                  </select>
                </label>
                <label className="contract-span-2">Descrizione compenso personalizzata<textarea value={contractForm.compensation_description} onChange={(e) => setContractForm({ ...contractForm, compensation_description: e.target.value })} placeholder={teacherPaymentSummary(contractTeacher)} /></label>
                <label>Luogo firma<input value={contractForm.signing_place} onChange={(e) => setContractForm({ ...contractForm, signing_place: e.target.value })} /></label>
                <label>Data firma<input type="date" value={contractForm.signing_date} onChange={(e) => setContractForm({ ...contractForm, signing_date: e.target.value })} /></label>
                <label className="contract-span-2">Foro competente facoltativo<input value={contractForm.competent_court} onChange={(e) => setContractForm({ ...contractForm, competent_court: e.target.value })} placeholder="Lascia vuoto per usare la formulazione secondo legge" /></label>
              </div>

              {contractMutation.error ? <p className="form-error contract-error">{contractMutation.error.message}</p> : null}
              <div className="teacher-contract-actions">
                <span>Il PDF viene generato sul dispositivo e non viene caricato online.</span>
                <button type="button" className="topbar__button" onClick={closeContract}>Annulla</button>
                <button className="topbar__button topbar__button--primary" disabled={contractMutation.isPending}><Download size={17} /> {contractMutation.isPending ? 'Salvo e genero…' : 'Salva dati e genera PDF'}</button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </section>
  )
}
