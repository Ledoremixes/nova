import test from 'node:test'
import assert from 'node:assert/strict'
import { calculateTeacherMonth } from '../src/lib/teacherMonth.js'

const month = '2026-12'
const teachers = ['a', 'b'].map(id => ({ id, percentuale_compenso: 20 }))
const courses = ['one', 'two'].map(id => ({ id, nome: id, prezzo_mensile: 40 }))
const links = [
  { insegnante_id: 'a', corso_id: 'one', percentuale_compenso: 40 },
  { insegnante_id: 'a', corso_id: 'two' },
  { insegnante_id: 'b', corso_id: 'two' },
]
const enrollments = courses.map(c => ({ id: c.id, tesseramento_id: 'student', corso_id: c.id,
  data_inizio: '2026-10-01', data_fine: '2026-11-30', stato: 'attivo' }))
const payment = { id: 'principal', tesseramento_id: 'student', periodo: month, stato: 'pagato',
  tipo: 'quota_mensile', nova_package_type: 'trimestrale', importo: 56.66 }
const allocations = courses.map(c => ({ payment_id: payment.id, corso_id: c.id, mese: month }))
const config = { month, teachers, courses, links, enrollments, history: [], catalog: [], tokenRules: [], allocations, payments: [payment] }
const totals = extra => calculateTeacherMonth({ ...config, ...extra }).summaries.map(p => p.total)

test('Una quota approvata continua dopo la cessazione solo per quel pagamento', () => {
  const result = calculateTeacherMonth(config)
  assert.equal(result.retained, 1)
  assert.deepEqual(totals({}), [17, 5.67])
  assert.deepEqual(result.summaries[0].breakdown.map(b => b.compenso), [11.33, 5.67])
  assert.equal(JSON.stringify(result).includes('"student"'), false)
  assert.deepEqual(totals({ allocations: [] }), [0, 0])
  assert.deepEqual(totals({ payments: [{ ...payment, id: 'another' }] }), [0, 0])
  assert.deepEqual(totals({ month: '2027-01' }), [0, 0])
  assert.deepEqual(totals({ payments: [{ ...payment, stato: 'sospeso' }] }), [0, 0])
  assert.deepEqual(totals({ payments: [{ ...payment, stato: 'da_pagare' }] }), [0, 0])
})
test('Nessun doppio conteggio dopo una riattivazione o se una tessera è stata pagata', () => {
  const active = enrollments.map(e => ({ ...e, data_fine: null }))
  const card = { ...payment, id: 'card', tipo: 'tessera', importo: 25 }
  assert.deepEqual(totals({ enrollments: active, payments: [payment, card] }), [17, 5.67])
  assert.deepEqual(totals({ enrollments: active, allocations: [], payments: [payment, card] }), [17, 5.67])
  assert.deepEqual(totals({ links: links.map(l => ({ ...l, attivo: false })) }), [0, 0])
})
