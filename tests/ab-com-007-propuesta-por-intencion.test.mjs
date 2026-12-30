// AB-COM-007 R6: reproduce la validación productiva del 29-dic-2026 (v101) y el recorrido hasta la propuesta.
// El index.ts REAL corre con proveedores simulados: no hay reservas, pagos ni mensajes reales. Nombre ficticio y fechas relativas a hoy.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'
import { personasDelMensaje, extraerFicha } from '../supabase/functions/whatsapp-bot/continuidad.ts'
import { intencionDeReserva, datosDePropuesta } from '../supabase/functions/whatsapp-bot/intencion-reserva.ts'

// Entrada y salida futuras dentro de un mismo mes (días 11 a 13)
const mes = ymdFromToday(120).slice(0, 7)
const ci = `${mes}-11`, co = `${mes}-13`
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']
const FECHAS = `del 11 al 13 de ${MESES[Number(mes.slice(5)) - 1]} de ${mes.slice(0, 4)}`

const PROPUESTA = /Todavía no he creado ninguna reserva[\s\S]*Departamento 4[\s\S]*2 personas\.\nA nombre de: Prueba Interna\nTotal: \$100\.000[\s\S]*\nRef\. DEP4\./
const marcador = (tipo, extra = {}) => `##${tipo}##` + JSON.stringify({ unit_code: 'DEP4', check_in: ci, check_out: co, ...extra })

async function bot() {
    const b = await loadBot()
    b.db.units.push({ id: 'u4', code: 'DEP4', name: 'Departamento 4', unit_type: 'departamento', capacity_total: 5, base_price: 50000, property_id: 'p1', is_active: true })
    const escrituras = []
    b.db.hooks.onQuery = q => { if (q.action !== 'select' && ['core_reservations', 'core_guests'].includes(q.table)) escrituras.push(`${q.action}:${q.table}`) }
    b.turno = async (texto, ...modelo) => {
        b.claude.queue.length = 0
        b.claude.queue.push(...modelo.map(m => claudeOk(m)))
        await b.send(texto)
        return b.guestMessages().at(-1)
    }
    b.pagos = () => b.sent.other.filter(u => u.includes('create-payment')).length
    b.sinEfectos = paso => {
        assert.deepEqual(escrituras, [], `escrituras tras «${paso}»`)
        assert.equal(b.db.reservations.length, 0, paso)
        assert.equal(b.pagos(), 0, paso)
        assert.equal(b.karinaNotices().length, 0, paso)
    }
    return b
}

/** Los seis primeros turnos de la conversación real (19:03–19:05). */
async function hastaElCierre(b) {
    await b.turno(`Hola, es una prueba interna. ¿Tienen disponibilidad para 2 adultos ${FECHAS}?`,
        '¡Hola! Antes de verificar, cuéntame: ¿viajan niños con ustedes, o serían solo los 2 adultos?')
    await b.turno('Me interesa el Departamento 4. A nombre de Prueba Interna.', 'Aún me falta un dato: ¿viajan niños o serían solo los 2 adultos?')
    await b.turno('¿Tiene estacionamiento?', 'Hay estacionamiento gratuito en la calle. ¿viajan niños o serían solo los 2 adultos?')
    const disponibilidad = await b.turno('solo 2 adultos', marcador('VERIFICAR_DISPONIBILIDAD', { personas: 2 }))
    assert.match(disponibilidad, /está disponible[\s\S]*para 2 personas/)
    await b.turno('No, no reserven. Era solo una prueba.', '¡Perfecto, no se genera ninguna reserva!')
    await b.turno('Gracias, hasta luego.', '¡Gracias por escribirnos!')
    for (const m of b.guestMessages()) assert.doesNotMatch(m, /Ref\. /, 'sin pedirla no hay propuesta (ni después de negarse)')
    b.sinEfectos('cierre')
}

const PIDE = `Muéstrame la propuesta de reserva con el precio total para el Departamento 4, ${FECHAS}, para dos adultos sin niños, a nombre de Prueba Interna. Todavía no voy a confirmar.`

// Lo que el modelo puede contestar a las 19:11; en producción fue COTIZAR sin «personas».
const RESPUESTAS_19_11 = {
    'COTIZAR sin personas (lo ocurrido)': [marcador('COTIZAR')],
    'COTIZAR con personas': [marcador('COTIZAR', { personas: 2 })],
    'VERIFICAR': [marcador('VERIFICAR_DISPONIBILIDAD')],
    'pide su propia confirmación': ['Perfecto: Departamento 4, 2 adultos, a nombre de Prueba Interna. ¿Confirmas estos datos?'],
    'vuelve a pedir datos': ['¿Cuántas personas son en total y a nombre de quién?'],
    'emite el marcador de reserva': ['##RESERVA_LISTA##' + JSON.stringify({ nombre: 'Prueba Interna', check_in: ci, check_out: co, personas: 2, unidad_codigo: 'DEP4' })],
}

for (const [caso, respuesta] of Object.entries(RESPUESTAS_19_11)) {
    test(`conversación del 29-dic: a las 19:11 llega la propuesta aunque el modelo ${caso}`, async () => {
        const b = await bot()
        await hastaElCierre(b)
        const r = await b.turno(PIDE, ...respuesta)
        assert.match(r, PROPUESTA)
        assert.doesNotMatch(r, /cuántas personas|nombre completo/i)
        b.sinEfectos(caso)
        const otra = await b.turno('Somos 2 personas en total: 2 adultos y 0 niños. Me interesa reservar el Departamento 4. Muéstrame la propuesta para revisarla.', marcador('COTIZAR', { personas: 2 }))
        assert.match(otra, PROPUESTA)
        b.sinEfectos('19:13')
        b.restore()
    })
}

test('la propuesta así emitida conserva la autorización: el «sí» crea una sola solicitud (simulada) y no se reutiliza', async () => {
    const b = await bot()
    await hastaElCierre(b)
    await b.turno(PIDE, marcador('COTIZAR'))
    await b.turno('¿Tiene cocina?', 'Sí, tiene cocina equipada.')
    b.sinEfectos('consulta')
    assert.doesNotMatch(b.guestMessages().at(-1), /Ref\. /, 'una pregunta posterior no repite la propuesta')
    await b.turno(PIDE, marcador('COTIZAR'))
    const r = await b.turno('Sí, confirmo', 'Listo')
    assert.match(r, /pago\.test/)
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1)
    await b.turno('Sí, confirmo', 'Listo')
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1)
    b.restore()
})

test('cotización con nombre conocido: ofrece la propuesta sin volver a pedirlo, y un «sí» la muestra sin reservar', async () => {
    const b = await bot()
    await b.turno(`Hola, soy Prueba Interna. ¿Cuánto cuesta el Departamento 4 ${FECHAS} para 2 adultos sin niños?`, marcador('COTIZAR'))
    const cotizacion = b.guestMessages().at(-1)
    assert.match(cotizacion, /\$100\.000[\s\S]*propuesta de reserva a nombre de Prueba Interna\?/)
    assert.doesNotMatch(cotizacion, /cuántas personas|nombre completo|Ref\./i)
    const r = await b.turno('Sí, por favor', 'Claro')
    assert.match(r, PROPUESTA)
    b.sinEfectos('sí a la oferta')
    b.restore()
})

test('la intención sigue vigente mientras faltan datos: al completarlos llega la propuesta', async () => {
    const b = await bot()
    await b.turno(`Quiero reservar el Departamento 4 ${FECHAS}, somos 2 adultos sin niños.`, 'Perfecto, ¿a nombre de quién?')
    b.sinEfectos('sin nombre')
    const r = await b.turno('Prueba Interna', 'Gracias, ¿confirmas los datos?')
    assert.match(r, PROPUESTA)
    b.sinEfectos('nombre')
    b.restore()
})

test('sin intención, con negativa o con la unidad ocupada no hay propuesta', async () => {
    const consulta = `Hola, soy Prueba Interna, somos 2 adultos sin niños. ¿Cuánto cuesta el Departamento 4 ${FECHAS}?`
    for (const texto of [consulta, `${consulta} No quiero reservar todavía.`, `${consulta} No me muestres ninguna propuesta.`, `${consulta} Si quiero reservar, ¿cómo pago?`]) {
        const b = await bot()
        const r = await b.turno(texto, marcador('COTIZAR'))
        assert.doesNotMatch(r, /Ref\. /, texto)
        b.sinEfectos(texto)
        b.restore()
    }
    const b = await bot()
    b.db.reservations.push({ unit_id: 'u4', status: 'confirmed', check_in: ci, check_out: co, created_at: new Date().toISOString(), notes: null })
    const r = await b.turno(PIDE, marcador('COTIZAR'))
    assert.doesNotMatch(r, /Ref\. /)
    assert.match(r, /no está disponible/)
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 0); assert.equal(b.karinaNotices().length, 0)
    b.restore()
})

const AUSENCIA = {
    es: ['solo 2 adultos', 'Solamente dos adultos', 'dos adultos sin niños', 'somos 2, sin menores', 'no viajan niños', 'no llevamos niños', 'ningún niño'],
    en: ['just 2 adults', '2 adults only', 'two adults, no children', 'no kids', 'we are travelling without children', 'not bringing any kids'],
    de: ['nur 2 Erwachsene', 'zwei Erwachsene ohne Kinder', 'keine Kinder'],
    pt: ['só 2 adultos', 'apenas dois adultos', 'dois adultos sem crianças', 'não há crianças', 'nenhuma criança'],
}
for (const [idioma, textos] of Object.entries(AUSENCIA)) {
    test(`${idioma}: ausencia de niños reconocida`, () => {
        for (const t of textos) assert.equal(personasDelMensaje(t)?.ninos, 0, t)
    })
}

test('lo que no afirma ausencia de niños no se interpreta como tal', () => {
    for (const t of [
        '2 adultos', '¿Se puede ir sin niños?', 'no sé si hay niños', 'sin niños menores de 2 años', 'no children under 2', 'no somos solo adultos',
        'solo 2 adultos y 1 niño', 'no, los niños no van en la cama grande', '¿Es solo para adultos?', 'solo una noche para 2 adultos', 'we are not just adults',
    ]) assert.notEqual(personasDelMensaje(t)?.ninos, 0, t)
})

test('«somos 2» y después «sin niños», o un «no» a la pregunta sobre niños, dejan el total completo', () => {
    const u = (content) => ({ role: 'user', content }), a = (content) => ({ role: 'assistant', content })
    const hoy = ymdFromToday(0)
    const f = extraerFicha([u('Somos 2'), u('sin niños')], hoy)
    assert.deepEqual([f.total, f.adultos, f.ninos], [2, 2, 0])
    const g = extraerFicha([u('2 adultos'), a('¿Viajan niños con ustedes?'), u('No')], hoy)
    assert.deepEqual([g.adultos, g.ninos], [2, 0])
    const h = extraerFicha([u('2 adultos'), a('¿Viajan niños? ¿Traen mascota?'), u('No')], hoy)
    assert.equal(h.ninos, undefined, 'con dos preguntas el «no» es ambiguo')
})

test('con niños, la propuesta exige las edades y los de hasta 2 años no ocupan plaza', () => {
    const base = { nombre: 'Prueba Interna', checkIn: ci, checkOut: co, unidad: { code: 'DEP4', name: 'Departamento 4' }, adultos: 2, ninos: 2 }
    assert.equal(datosDePropuesta(base), null)
    assert.equal(datosDePropuesta({ ...base, edades: [1, 8], edadesNinos: true }).personas, 3)
    assert.equal(datosDePropuesta({ ...base, ninos: 0 }, { unidad: 'CAB1' }), null, 'el modelo y el huésped no coinciden')
})

test('intención de reservar en los cuatro idiomas', () => {
    const vigente = t => intencionDeReserva([{ role: 'user', content: t }]).vigente
    for (const t of ['Quiero reservar', 'Sí quiero reservar', 'Me interesa reservar el Departamento 4', 'I would like to book', "Can you send me the proposal?", 'Ich möchte buchen', 'Bitte zeigen Sie mir den Reservierungsvorschlag', 'Quero reservar', 'Pode me enviar a proposta?'])
        assert.equal(vigente(t), 'pide', t)
    for (const t of ['¿Cuánto cuesta?', 'No quiero reservar', "I don't want to book", 'Ich möchte nicht buchen', 'Não quero reservar', 'Si quiero reservar, ¿qué hago?', '¿Tienen estacionamiento?'])
        assert.notEqual(vigente(t), 'pide', t)
})
