import { useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { UsdEstimate } from './PriceTag'
import { buildWaUrl } from '../config/contact'
import { formatCLP } from '../data/unitDefaults'
import { armarParametrosEstadia } from '../data/estadiaUrl'
import { unitSlug } from '../data/unitSlug'
import { useLang } from '../i18n/LangContext'
import { withLang } from '../i18n/languages'
import { trackAlternativasVistas, trackAlternativaSeleccionada } from '../lib/analytics'

const DATE_LOCALES = { en: 'en-US', de: 'de-DE', pt: 'pt-BR' }
function formatDate(iso, lang) {
    return new Date(iso + 'T12:00:00').toLocaleDateString(DATE_LOCALES[lang] || 'es-CL', { day: 'numeric', month: 'short', year: 'numeric' })
}

/**
 * Alternativas VERIFICADAS por el servidor de datos (src/data/alternativas.js): solo se muestran con disponibilidad y
 * total real confirmados. Ninguna acción crea una reserva, solicitud ni pago: seleccionar cambia las fechas del
 * formulario o abre la ficha, que vuelve a verificar disponibilidad y precio antes de continuar.
 *
 * @param {{ alternativas: Array, etapa: string|null, huespedes: number, fuente: string, claveMedicion: string,
 *           unidadActualId?: string|null, onSeleccionar?: (alt) => void, etiquetaSeleccion?: string }} props
 */
export default function AlternativasAlojamiento({ alternativas, etapa, huespedes, fuente, claveMedicion, unidadActualId = null, onSeleccionar, etiquetaSeleccion }) {
    const { t } = useTranslation()
    const lang = useLang()

    // Medición: una sola vez por presentación (misma búsqueda), sin datos personales, fechas exactas, unidades ni importes.
    // La ficha monta dos widgets (móvil y escritorio) y solo uno es visible: el oculto no mide, para no duplicar el evento.
    const medida = useRef(null)
    const raiz = useRef(null)
    useEffect(() => {
        if (!alternativas?.length || medida.current === claveMedicion) return
        if (!raiz.current || raiz.current.getClientRects().length === 0) return
        medida.current = claveMedicion
        trackAlternativasVistas({ fuente, etapa, cantidad: alternativas.length })
    }, [claveMedicion])

    if (!alternativas?.length) return null

    return (
        <section ref={raiz} className="mt-6 text-left" data-testid="alternativas" aria-labelledby="alternativas-titulo">
            <h3 id="alternativas-titulo" className="font-black text-slate-900 text-lg">{t('alternatives.title')}</h3>
            <p className="text-slate-500 text-sm mb-4">
                {etapa === 'otras_unidades' ? t('alternatives.subtitleUnits') : t('alternatives.subtitleDates')}
            </p>
            <ul className="space-y-3">
                {alternativas.map((a, i) => {
                    const unit = a.unit
                    const mismaUnidad = a.unitId === unidadActualId
                    const desp = Math.abs(a.desplazamiento)
                    const etiquetaDesp = a.desplazamiento === 0 ? t('alternatives.sameDates')
                        : a.desplazamiento < 0 ? t('alternatives.shiftBefore', { count: desp }) : t('alternatives.shiftAfter', { count: desp })
                    const alMedir = () => trackAlternativaSeleccionada({ fuente, etapa, posicion: i + 1, desplazamiento: desp, mismaUnidad })
                    const href = withLang(lang, `/unidad/${unitSlug(unit || { code: a.code })}`)
                        + armarParametrosEstadia({ checkIn: a.checkIn, checkOut: a.checkOut, guests: huespedes, total: a.total })
                    const claseBoton = 'inline-flex items-center justify-center px-4 py-2 bg-primary-500 hover:bg-primary-600 text-white font-semibold text-sm rounded-xl transition-colors'
                    return (
                        <li key={`${a.unitId}|${a.checkIn}`} data-testid="alternativa" data-unidad={a.code} data-entrada={a.checkIn} data-salida={a.checkOut}
                            className="bg-white rounded-2xl shadow-md border border-slate-100 p-4 flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-5">
                            <div className="flex-1 min-w-0">
                                <div className="font-bold text-slate-900 leading-tight">{unit?.name || a.code}</div>
                                <div className="text-sm text-slate-600 mt-0.5">
                                    {formatDate(a.checkIn, lang)} → {formatDate(a.checkOut, lang)} · {t('booking.nights', { count: a.nights })}
                                </div>
                                <div className="text-xs text-slate-500 mt-0.5">
                                    {etiquetaDesp} · {t('common.capacity', { count: a.capacidad })}
                                </div>
                            </div>
                            <div className="sm:text-right" data-testid="alternativa-precio">
                                <div className="text-xs text-slate-400">{t('search.stayTotal')}</div>
                                <div className="text-primary-600 font-bold text-lg leading-tight">{formatCLP(a.total, lang)}</div>
                                <div className="text-xs text-slate-400">{t('booking.average', { price: formatCLP(a.promedio, lang) })}</div>
                                <UsdEstimate clp={a.total} showCharge />
                            </div>
                            {a.tipo === 'otras_fechas' && onSeleccionar && (mismaUnidad || !unidadActualId) ? (
                                <button type="button" data-testid="alternativa-seleccionar" className={claseBoton}
                                    onClick={() => { alMedir(); onSeleccionar(a) }}>
                                    {etiquetaSeleccion}
                                </button>
                            ) : (
                                <Link to={href} data-testid="alternativa-ver" className={claseBoton} onClick={alMedir}>
                                    {t('alternatives.viewUnit')}
                                </Link>
                            )}
                        </li>
                    )
                })}
            </ul>
            <p className="mt-3 text-xs text-slate-500">{t('alternatives.verifyNote')}</p>
        </section>
    )
}

/** Aviso cuando no se pudieron verificar las alternativas (fallo de disponibilidad o de tarifas): no se ofrece nada sin confirmar. */
export function AlternativasNoVerificadas({ mensajeWhatsApp }) {
    const { t } = useTranslation()
    return (
        <div className="mt-4 p-4 bg-amber-50 border border-amber-100 rounded-xl text-amber-800 text-sm text-left" data-testid="alternativas-error">
            <p>{t('alternatives.error')}</p>
            <a href={buildWaUrl(mensajeWhatsApp)} target="_blank" rel="noopener noreferrer" className="inline-block mt-2 font-semibold underline">
                {t('search.overCapacityCta')}
            </a>
        </div>
    )
}

/** Sin alternativas verificadas para ese grupo. */
export function SinAlternativas() {
    const { t } = useTranslation()
    return <p className="mt-4 text-sm text-slate-500 text-left" data-testid="alternativas-ninguna">{t('alternatives.none')}</p>
}
