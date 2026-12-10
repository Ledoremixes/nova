import assert from 'node:assert/strict'
import test from 'node:test'
import { enrollmentIsActiveForMonth } from '../src/lib/packagePricing.js'
import { summarizeMonthlyTuitionPayments } from '../src/lib/paymentLedger.js'

const former = {
  id: 'course-cosmina',
  stato: 'attivo',
  data_inizio: '2026-09-01',
  data_fine: '2026-10-31',
  rinnovo_attivo: false,
}

test('Dopo cessazione a novembre la frequentazione resta valida a settembre e ottobre', () => {
  assert.equal(enrollmentIsActiveForMonth(former, '2026-09'), true)
  assert.equal(enrollmentIsActiveForMonth(former, '2026-10'), true)
  assert.equal(enrollmentIsActiveForMonth(former, '2026-11'), false)
  assert.equal(enrollmentIsActiveForMonth(former, '2026-12'), false)
})

test('Iscrizioni programmate per mesi futuri annullate non generano quote', () => {
  const planned = { stato: 'annullato', data_inizio: '2027-01-01', data_fine: null, rinnovo_attivo: false }
  assert.equal(enrollmentIsActiveForMonth(planned, '2027-01'), false)
})

test('I pagamenti storici restano associati ai mesi di competenza', () => {
  const payments = [
    { periodo: '2026-09', tipo: 'quota_mensile', stato: 'pagato', importo: 40,
      descrizione: 'Quota mensile settembre', updated_at: '2026-09-25T10:00:00Z' },
    { periodo: '2026-10', tipo: 'quota_mensile', stato: 'pagato', importo: 40,
      descrizione: 'Quota mensile ottobre', updated_at: '2026-10-25T10:00:00Z' },
    { periodo: '2026-11', tipo: 'quota_mensile', stato: 'sospeso', importo: 0,
      descrizione: 'Quota mensile novembre', updated_at: '2026-11-11T10:00:00Z' },
  ]
  const sept = summarizeMonthlyTuitionPayments({ payments, selectedMonth:'2026-09', totalDue:40 })
  const oct = summarizeMonthlyTuitionPayments({ payments, selectedMonth:'2026-10', totalDue:40 })
  const nov = summarizeMonthlyTuitionPayments({ payments, selectedMonth:'2026-11', totalDue:0 })
  assert.equal(sept.paid,40)
  assert.equal(oct.paid,40)
  assert.equal(nov.status,'sospeso')
  assert.equal(nov.paid,0)
})
