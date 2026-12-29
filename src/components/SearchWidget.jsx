import { useState, useEffect, useRef } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { searchUnits, cotizarUnidades, searchAlternatives, alternativasActivas } from '../data/units'
import AlternativasAlojamiento, { AlternativasNoVerificadas, SinAlternativas } from './AlternativasAlojamiento'
import { armarParametrosEstadia } from '../data/estadiaUrl'
import { UsdEstimate } from './PriceTag'
import { enteroDesde } from '../data/capacidad'
import { hoyLocal } from '../lib/fechaLocal'
import { nuevoIdBusqueda, registrarBusqueda, confirmarPresentacion, tramoAnticipacion, mesEntrada } from '../lib/searchLog'
import { buildWaUrl } from '../config/contact'
import { getUnitImage } from '../data/unitImages'
import { unitSlug } from '../data/unitSlug'
import { localizedDescription } from '../data/unitDescription'
import { formatCLP } from '../data/unitDefaults'
import { formatBedConfig } from '../data/bedConfig'
import { useLang } from '../i18n/LangContext'
import { withLang } from '../i18n/languages'
import { toAnalyticsItem, trackViewItemList, trackSelectItem, trackCheckAvailability } from '../lib/analytics'

const SEARCH_LIST = { listId: 'search_results', listName: 'Search results' }

const DATE_LOCALES = { en: 'en-US', de: 'de-DE', pt: 'pt-BR' }

function formatDate(isoDate, lang) {
    return new Date(isoDate + 'T00:00:00').toLocaleDateString(DATE_LOCALES[lang] || 'es-CL', {
        day: 'numeric', month: 'long',
    })
}

function ResultCard({ unit, stay, quote, quoteError }) {
    const lang = useLang()
    const { t } = useTranslation()
    const imageUrl = getUnitImage(unit)
    const capacity = unit.capacity_total ?? 0
    const typeLabel = unit.unit_type === 'cabana' ? t('common.typeCabana') : t('common.typeDepartamento')
    const typeColor = unit.unit_type === 'cabana'
        ? 'bg-amber-100 text-amber-700'
        : 'bg-primary-100 text-primary-700'
    const detailHref = withLang(lang, `/unidad/${unitSlug(unit)}`) + armarParametrosEstadia({ ...stay, total: quote?.total ?? null })
    const displayDescription = localizedDescription(unit, lang)

    return (
        <div className="bg-white rounded-2xl overflow-hidden shadow-md hover:shadow-xl transition-shadow flex flex-col sm:flex-row">
            <div className="relative sm:w-52 h-48 sm:h-auto flex-shrink-0 overflow-hidden">
                <img
                    src={imageUrl}
                    alt={unit.name || typeLabel}
                    loading="lazy"
                    decoding="async"
                    className="w-full h-full object-cover"
                    onError={e => {
                        e.target.onerror = null
                        e.target.src = unit.unit_type === 'cabana'
                            ? '/images/common/hero_cabanasa_artebrisa.png'
                            : '/images/common/hero_departamentos_patagonia.png'
                    }}
                />
                <span className={`absolute top-3 left-3 px-2.5 py-1 rounded-full text-xs font-bold ${typeColor}`}>
                    {typeLabel}
                </span>
            </div>

            <div className="p-5 flex flex-col flex-1">
                <h3 className="font-bold text-slate-900 text-base sm:text-lg leading-tight mb-2">
                    {unit.name}
                </h3>

                <div className="flex items-center gap-1.5 text-slate-500 text-sm mb-3">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" /><circle cx="9" cy="7" r="4" />
                        <path d="M23 21v-2a4 4 0 00-3-3.87" /><path d="M16 3.13a4 4 0 010 7.75" />
                    </svg>
                    {t('common.capacity', { count: capacity })}
                    {unit.bed_config && <span className="text-slate-300 mx-0.5">·</span>}
                    {unit.bed_config && <span>{formatBedConfig(unit.bed_config, t, lang)}</span>}
                </div>

                {displayDescription && (
                    <p className="text-slate-500 text-sm leading-relaxed mb-3 flex-1 line-clamp-2">
                        {displayDescription}
                    </p>
                )}

                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between mt-auto pt-3 border-t border-slate-100 gap-3">
                    {/* Con fechas: total real de la estadía. Nunca se sustituye por la tarifa base. */}
                    <div data-testid="precio-estadia" className="text-left">
                        {quote ? (
                            <>
                                <div className="text-xs text-slate-400">{t('search.stayTotal')}</div>
                                <div className="text-primary-600 font-bold text-lg leading-tight">{formatCLP(quote.total, lang)}</div>
                                <div className="text-xs text-slate-400">
                                    {t('booking.nights', { count: quote.nights })} · {t('booking.average', { price: formatCLP(quote.avg, lang) })}
                                </div>
                                <UsdEstimate clp={quote.total} showCharge align="left" />
                            </>
                        ) : quoteError ? (
                            <span className="text-amber-700 text-xs font-semibold block max-w-[14rem]">{t('search.quoteError')}</span>
                        ) : (
                            <span className="text-primary-600 font-semibold text-sm">{t('booking.consult')}</span>
                        )}
                    </div>
                    <Link
                        to={detailHref}
                        onClick={() => trackSelectItem({ ...SEARCH_LIST, unit })}
                        className="flex items-center justify-center gap-1.5 w-full sm:w-auto whitespace-nowrap px-4 py-2.5 bg-primary-500 hover:bg-primary-600 text-white font-semibold text-sm rounded-xl transition-colors"
                    >
                        {t('search.viewAndBook')}
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M5 12h14M12 5l7 7-7 7" />
                        </svg>
                    </Link>
                </div>
            </div>
        </div>
    )
}

export default function SearchWidget() {
    const today = hoyLocal()
    const { t } = useTranslation()
    const lang = useLang()
    const { pathname } = useLocation()
    const source = /\/trek\/?$/.test(pathname) ? 'web_trek' : 'web_home' // Home o Trek (mismo buscador)

    const [checkIn, setCheckIn]     = useState('')
    const [checkOut, setCheckOut]   = useState('')
    const [guests, setGuests]       = useState(2)
    const [results, setResults]     = useState(null)
    const [loading, setLoading]     = useState(false)
    const [apiError, setApiError]   = useState(null)
    const [overCapacity, setOverCapacity] = useState(null) // { max } si el grupo supera a toda unidad individual
    const [formError, setFormError] = useState(null)
    const [quotes, setQuotes]       = useState(null)  // Map unit.id → cotización (o null = sin precio)
    const [quoteError, setQuoteError] = useState(false) // las tarifas no se pudieron leer: se informa, no se inventa
    const [stay, setStay]           = useState(null)  // fechas y huéspedes de la búsqueda mostrada
    const reportedResults = useRef(null)
    const searchSeq = useRef(0)                          // ignora respuestas de búsquedas ya reemplazadas
    const formCardRef = useRef(null)
    const checkInRef = useRef(null)
    const [presentacion, setPresentacion] = useState(null) // { id, seq, registrada } de la búsqueda cuyo resultado se acaba de mostrar
    // Alternativas (Lote 5): solo cuando no hay disponibilidad. { estado: 'cargando'|'ok'|'sin_alternativas'|'error', etapa, alternativas, clave }
    const [alt, setAlt] = useState(null)
    const altSeq = useRef(0) // cada cálculo de alternativas toma un número: solo vale el último y solo mientras no cambie el formulario
    // Las alternativas pertenecen a UNA búsqueda (fechas y huéspedes con que se calcularon). Cualquier cambio del formulario las
    // invalida y descarta las respuestas pendientes; además nunca se muestran si no coinciden con el formulario actual.
    const invalidarAlternativas = () => { altSeq.current += 1; setAlt(null) }
    const irAModificarFechas = () => {
        formCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        setTimeout(() => checkInRef.current?.focus({ preventScroll: true }), 350)
    }
    const altVigente = alt && alt.busqueda && alt.busqueda.checkIn === checkIn && alt.busqueda.checkOut === checkOut && alt.busqueda.guests === guests ? alt : null

    // Confirmación de presentación: solo DESPUÉS de que React pintó el resultado (también vacío o de error) y solo si
    // esa búsqueda sigue siendo la vigente. Una respuesta obsoleta nunca llega aquí (no cambia el estado visible).
    useEffect(() => {
        if (!presentacion || presentacion.seq !== searchSeq.current) return
        confirmarPresentacion(presentacion.id, presentacion.registrada)
    }, [presentacion])

    useEffect(() => {
        if (!results || reportedResults.current === results) return
        reportedResults.current = results
        if (results.length > 0) {
            trackViewItemList({ ...SEARCH_LIST, items: results.map(toAnalyticsItem) })
        }
    }, [results])

    // Lo que muestran los resultados (texto «Sin disponibilidad», exceso de capacidad, cabecera) corresponde SIEMPRE a la búsqueda
    // ejecutada (`stay`), no a lo que el visitante esté editando en el formulario antes de buscar de nuevo.
    const ejecutada = stay ?? { checkIn, checkOut, guests }
    const nightsEjecutada = ejecutada.checkIn && ejecutada.checkOut && ejecutada.checkOut > ejecutada.checkIn
        ? Math.round((new Date(ejecutada.checkOut) - new Date(ejecutada.checkIn)) / 86400000)
        : null

    const nights = checkIn && checkOut && checkOut > checkIn
        ? Math.round((new Date(checkOut) - new Date(checkIn)) / 86400000)
        : null

    // Alternativas verificadas (disponibilidad y tarifas reales, Lotes 2 y 3). Nunca reserva ni cobra nada.
    async function cargarAlternativas(seq, b, units) {
        if (!alternativasActivas()) return // interruptor VITE_ALTERNATIVAS=false: comportamiento previo
        const token = ++altSeq.current
        const vigente = () => seq === searchSeq.current && token === altSeq.current
        setAlt({ estado: 'cargando', busqueda: b })
        try {
            const r = await searchAlternatives({ checkIn: b.checkIn, checkOut: b.checkOut, guests: b.guests, hoy: today, units })
            if (!vigente()) return
            setAlt({ estado: r.estado === 'ok' ? 'ok' : r.estado === 'sin_alternativas' ? 'sin_alternativas' : 'nada', etapa: r.etapa, alternativas: r.alternativas, clave: String(token), busqueda: b })
        } catch (err) {
            console.error('No se pudieron verificar las alternativas:', err)
            if (vigente()) setAlt({ estado: 'error', busqueda: b })
        }
    }

    // El visitante elige fechas alternativas: se cargan en el formulario y se vuelve a verificar TODO (disponibilidad y precio).
    // Solo con las alternativas vigentes y con los huéspedes con que se calcularon (nunca con valores del formulario que hayan cambiado después).
    function seleccionarAlternativa(a) {
        const b = altVigente?.busqueda
        if (!b || !altVigente.alternativas.includes(a)) return
        setCheckIn(a.checkIn)
        setCheckOut(a.checkOut)
        setGuests(b.guests)
        ejecutarBusqueda({ checkIn: a.checkIn, checkOut: a.checkOut, guests: b.guests })
    }

    function handleSearch(e) {
        e.preventDefault()

        if (!checkIn || !checkOut) {
            setFormError(t('search.errorDates'))
            return
        }
        if (checkOut <= checkIn) {
            setFormError(t('search.errorOrder'))
            return
        }
        ejecutarBusqueda({ checkIn, checkOut, guests })
    }

    async function ejecutarBusqueda({ checkIn, checkOut, guests }) {
        const nights = Math.round((new Date(checkOut) - new Date(checkIn)) / 86400000)
        setFormError(null)
        setApiError(null)
        invalidarAlternativas()
        setResults(null)
        setOverCapacity(null)
        setQuotes(null)
        setQuoteError(false)
        setLoading(true)
        const seq = ++searchSeq.current
        const busqueda = { checkIn, checkOut, guests }
        // Registro interno: una sola fila por búsqueda válida, con el resultado REAL. No bloquea ni afecta al buscador.
        const id = nuevoIdBusqueda()
        const meta = { id, source, scope: 'general', lang, checkIn, checkOut, guests }
        let registrada = Promise.resolve(false), yaRegistrada = false
        const registrar = resultado => { if (yaRegistrada) return; yaRegistrada = true; registrada = registrarBusqueda({ ...meta, resultado }) }
        const vigente = () => seq === searchSeq.current

        try {
            const { available, maxCapacity, overCapacity: excede, units: catalogo } = await searchUnits({ check_in: checkIn, check_out: checkOut, guests })
            if (!vigente()) {
                // Reemplazada antes de mostrarse: se registra lo comprobado, sin presentación ni precios.
                registrar(excede ? { tipo: 'ninguna', motivo: 'capacity' }
                    : available.length > 0 ? { tipo: 'disponible', unidades: available.map(u => ({ code: u.code, total: null })), tarifas: 'no_calculadas' }
                    : { tipo: 'ninguna', motivo: 'occupied' })
                return
            }
            trackCheckAvailability({
                guests,
                nights,
                available: available.length > 0,
                resultCount: available.length,
                pageType: 'home_search',
                checkInMonth: mesEntrada(checkIn),
                leadTimeBucket: tramoAnticipacion(checkIn, today),
                searchSource: source,
            })
            if (excede) {
                registrar({ tipo: 'ninguna', motivo: 'capacity' })
                setOverCapacity({ max: maxCapacity })
                setStay(busqueda)
                setResults([])
                setPresentacion({ id, seq, registrada })
                return
            }

            let cotizaciones = null, fallaTarifas = false
            if (available.length > 0) {
                try {
                    cotizaciones = await cotizarUnidades(available, { check_in: checkIn, check_out: checkOut })
                } catch (e) {
                    console.error('No se pudieron leer las tarifas:', e)
                    fallaTarifas = true
                }
                if (!vigente()) {
                    registrar({ tipo: 'disponible', unidades: available.map(u => ({ code: u.code, total: null })), tarifas: 'no_calculadas' })
                    return
                }
            }
            registrar(available.length === 0
                ? { tipo: 'ninguna', motivo: 'occupied' }
                : { tipo: 'disponible', unidades: available.map(u => ({ code: u.code, total: cotizaciones?.get(u.id)?.total ?? null })) })
            setStay(busqueda)
            setQuotes(cotizaciones)
            setQuoteError(fallaTarifas)
            setResults(available)
            setPresentacion({ id, seq, registrada })
            if (available.length === 0) cargarAlternativas(seq, busqueda, catalogo)
            setTimeout(() => {
                document.getElementById('search-results')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }, 80)
        } catch {
            registrar({ tipo: 'error', codigo: 'availability_error' })
            if (seq !== searchSeq.current) return
            setApiError(t('search.errorApi'))
            setPresentacion({ id, seq, registrada })
        } finally {
            if (seq === searchSeq.current) setLoading(false)
        }
    }

    return (
        <section className="bg-gradient-to-b from-primary-50 to-white py-8 px-4 sm:px-6">
            <div className="max-w-5xl mx-auto">

                {/* ── Formulario ── */}
                <div ref={formCardRef} className="scroll-mt-24 bg-white rounded-2xl shadow-lg border border-primary-100 overflow-hidden">
                    <div className="bg-primary-600 px-6 py-4">
                        <h2 className="text-white font-black text-xl sm:text-2xl">
                            {t('search.title')}
                        </h2>
                        <p className="text-primary-100 text-sm mt-0.5">
                            {t('search.subtitle')}
                        </p>
                    </div>

                    <form onSubmit={handleSearch} className="p-5 sm:p-6">
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-end">

                            <div>
                                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
                                    {t('search.checkIn')}
                                </label>
                                <input
                                    ref={checkInRef}
                                    type="date"
                                    min={today}
                                    value={checkIn}
                                    onChange={e => {
                                        setCheckIn(e.target.value)
                                        invalidarAlternativas()
                                        if (checkOut && checkOut <= e.target.value) setCheckOut('')
                                    }}
                                    required
                                    className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent"
                                />
                            </div>

                            <div>
                                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
                                    {t('search.checkOut')}
                                </label>
                                <input
                                    type="date"
                                    min={checkIn || today}
                                    value={checkOut}
                                    onChange={e => { setCheckOut(e.target.value); invalidarAlternativas() }}
                                    required
                                    className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent"
                                />
                            </div>

                            <div>
                                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
                                    {t('search.guests')}
                                </label>
                                <input
                                    type="number"
                                    min={1}
                                    value={guests}
                                    onChange={e => { setGuests(enteroDesde(e.target.value, 1)); invalidarAlternativas() }}
                                    className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent"
                                />
                            </div>

                            <div>
                                <button
                                    type="submit"
                                    disabled={loading}
                                    className="w-full px-5 py-2.5 bg-primary-500 hover:bg-primary-600 disabled:opacity-60 text-white font-bold rounded-xl transition-colors text-sm"
                                >
                                    {loading ? t('search.searching') : t('search.submit')}
                                </button>
                            </div>
                        </div>

                        {nights && (
                            <p className="mt-3 text-xs text-primary-600 font-semibold">
                                {t('search.nights', { count: nights })}
                            </p>
                        )}

                        {formError && (
                            <p className="mt-3 text-sm text-red-500 font-medium">{formError}</p>
                        )}
                    </form>
                </div>

                {/* ── Resultados ── */}
                <div id="search-results" className="scroll-mt-24">
                    {loading && (
                        <div className="mt-8 space-y-4">
                            {[...Array(3)].map((_, i) => (
                                <div key={i} className="bg-white rounded-2xl shadow-md h-40 animate-pulse" />
                            ))}
                        </div>
                    )}

                    {apiError && !loading && (
                        <div className="mt-6 p-4 bg-red-50 border border-red-100 rounded-xl text-red-600 text-sm">
                            {apiError}
                        </div>
                    )}

                    {results !== null && !loading && (
                        <div className="mt-6">
                            {overCapacity ? (
                                <div className="text-center py-12 px-4 bg-white rounded-2xl shadow-md border border-slate-100" data-testid="exceso-capacidad">
                                    <p className="text-4xl mb-3">👨‍👩‍👧‍👦</p>
                                    <h3 className="font-bold text-slate-800 text-lg mb-2">
                                        {t('search.overCapacityTitle')}
                                    </h3>
                                    <p className="text-slate-500 text-sm max-w-md mx-auto mb-4">
                                        {t('search.overCapacityBody', { max: overCapacity.max })}
                                    </p>
                                    <a
                                        href={buildWaUrl(`Hola! Somos un grupo de ${ejecutada.guests} personas y quisiéramos consultar opciones de alojamiento del ${ejecutada.checkIn} al ${ejecutada.checkOut}.`)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-2 px-5 py-2.5 bg-green-600 hover:bg-green-700 text-white font-bold text-sm rounded-xl transition-colors"
                                    >
                                        {t('search.overCapacityCta')}
                                    </a>
                                </div>
                            ) : results.length === 0 ? (
                                <>
                                <div className="text-center py-12 px-4 bg-white rounded-2xl shadow-md border border-slate-100">
                                    <p className="text-4xl mb-3">😔</p>
                                    <h3 className="font-bold text-slate-800 text-lg mb-2">
                                        {t('search.noResultsTitle')}
                                    </h3>
                                    <p className="text-slate-500 text-sm max-w-sm mx-auto">
                                        {t('search.noResultsPrefix')}{' '}
                                        <strong>{t('search.guestsCount', { count: ejecutada.guests })}</strong>{' '}
                                        {t('search.noResultsBetween')}{' '}
                                        <strong>{formatDate(ejecutada.checkIn, lang)}</strong>{' '}
                                        {t('search.noResultsAnd')}{' '}
                                        <strong>{formatDate(ejecutada.checkOut, lang)}</strong>.{' '}
                                        {t('search.noResultsSuffix')}
                                    </p>
                                    <button
                                        type="button"
                                        onClick={irAModificarFechas}
                                        data-testid="btn-modificar-fechas"
                                        className="mt-5 inline-flex items-center justify-center px-5 py-2.5 border border-primary-300 text-primary-700 bg-primary-50 hover:bg-primary-100 font-semibold text-sm rounded-xl transition-colors"
                                    >
                                        {t('search.modifyDates')}
                                    </button>
                                </div>
                                {altVigente?.estado === 'cargando' && (
                                    <p className="mt-4 text-sm text-slate-500 animate-pulse" data-testid="alternativas-cargando">{t('search.searching')}</p>
                                )}
                                {altVigente?.estado === 'ok' && (
                                    <AlternativasAlojamiento
                                        alternativas={altVigente.alternativas} etapa={altVigente.etapa} huespedes={altVigente.busqueda.guests}
                                        fuente={source} claveMedicion={altVigente.clave}
                                        onSeleccionar={seleccionarAlternativa} etiquetaSeleccion={t('alternatives.searchDates')}
                                    />
                                )}
                                {altVigente?.estado === 'sin_alternativas' && <SinAlternativas />}
                                {altVigente?.estado === 'error' && (
                                    <AlternativasNoVerificadas mensajeWhatsApp={`Hola! Somos ${altVigente.busqueda.guests} personas y quisiéramos consultar alternativas de alojamiento cerca del ${altVigente.busqueda.checkIn} al ${altVigente.busqueda.checkOut}.`} />
                                )}
                                </>
                            ) : (
                                <>
                                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-4">
                                        <div>
                                            <h3 className="font-black text-slate-900 text-lg">
                                                {t('search.resultsCount', { count: results.length })}
                                            </h3>
                                            <span className="text-sm text-slate-500">
                                                {t('search.nights', { count: nightsEjecutada })} · {t('search.guestsCount', { count: ejecutada.guests })}
                                            </span>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={irAModificarFechas}
                                            data-testid="btn-modificar-fechas"
                                            className="self-start sm:self-auto inline-flex items-center justify-center px-3.5 py-2 border border-primary-300 text-primary-700 bg-white hover:bg-primary-50 font-semibold text-xs sm:text-sm rounded-xl transition-colors"
                                        >
                                            {t('search.modifyDates')}
                                        </button>
                                    </div>
                                    <div className="space-y-4">
                                        {results.map(unit => (
                                            <ResultCard key={unit.id} unit={unit} stay={stay} quote={quotes?.get(unit.id) ?? null} quoteError={quoteError} />
                                        ))}
                                    </div>
                                </>
                            )}
                        </div>
                    )}
                </div>

            </div>
        </section>
    )
}
