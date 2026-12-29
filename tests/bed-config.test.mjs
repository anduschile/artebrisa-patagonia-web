import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { formatBedConfig } from '../src/data/bedConfig.js'

const locales = Object.fromEntries(
    ['es', 'en', 'de', 'pt'].map(lang => [
        lang,
        JSON.parse(fs.readFileSync(new URL(`../src/i18n/locales/${lang}.json`, import.meta.url), 'utf8')),
    ])
)

const makeT = lang => key => key.split('.').reduce((o, k) => o?.[k], locales[lang]) ?? key

const REAL_CASES = [
    {
        code: 'CAB-CHILCO',
        raw: 'camas individuales',
        expected: {
            es: 'camas individuales',
            en: 'single beds',
            de: 'Einzelbetten',
            pt: 'camas de solteiro',
        },
    },
    {
        code: 'CAB-CIRUELILLO',
        raw: 'Cama king + 2 dormitorios con camas individuales',
        expected: {
            es: 'Cama king + 2 dormitorios con camas individuales',
            en: 'king bed + 2 bedrooms with single beds',
            de: 'Kingsize-Bett + 2 Schlafzimmer mit Einzelbetten',
            pt: 'cama king + 2 quartos com camas de solteiro',
        },
    },
    {
        code: 'CAB-FLOR-DE-NOTRO',
        raw: 'Cama king + 2 camas de plaza y media',
        expected: {
            es: 'Cama king + 2 camas de plaza y media',
            en: 'king bed + 2 semi-double beds',
            de: 'Kingsize-Bett + 2 breite Einzelbetten',
            pt: 'cama king + 2 camas de solteirão',
        },
    },
    {
        code: 'CAB-LUPINO',
        raw: 'Cama king + altillo con 3 camas individuales',
        expected: {
            es: 'Cama king + altillo con 3 camas individuales',
            en: 'king bed + loft with 3 single beds',
            de: 'Kingsize-Bett + Dachboden mit 3 Einzelbetten',
            pt: 'cama king + mezanino com 3 camas de solteiro',
        },
    },
    {
        code: 'DEP-1',
        raw: '2 dormitorios (matrimonial + cama individual) + dormitorio con 2 camas',
        expected: {
            es: '2 dormitorios (matrimonial + cama individual) + dormitorio con 2 camas',
            en: '2 bedrooms (double bed + single bed) + bedroom with 2 single beds',
            de: '2 Schlafzimmer (Doppelbett + Einzelbett) + Schlafzimmer mit 2 Einzelbetten',
            pt: '2 quartos (cama de casal + cama de solteiro) + quarto com 2 camas de solteiro',
        },
    },
    {
        code: 'DEP-2',
        raw: 'cama matrimonial + cama individual',
        expected: {
            es: 'cama matrimonial + cama individual',
            en: 'double bed + single bed',
            de: 'Doppelbett + Einzelbett',
            pt: 'cama de casal + cama de solteiro',
        },
    },
    {
        code: 'DEP-3',
        raw: '2 dormitorios (matrimonial + 2 camas individuales)',
        expected: {
            es: '2 dormitorios (matrimonial + 2 camas individuales)',
            en: '2 bedrooms (double bed + 2 single beds)',
            de: '2 Schlafzimmer (Doppelbett + 2 Einzelbetten)',
            pt: '2 quartos (cama de casal + 2 camas de solteiro)',
        },
    },
    {
        code: 'DEP-4',
        raw: '2 dormitorios (matrimonial + 2 camas individuales) + sofá cama',
        expected: {
            es: '2 dormitorios (matrimonial + 2 camas individuales) + sofá cama',
            en: '2 bedrooms (double bed + 2 single beds) + sofa bed',
            de: '2 Schlafzimmer (Doppelbett + 2 Einzelbetten) + Schlafsofa',
            pt: '2 quartos (cama de casal + 2 camas de solteiro) + sofá-cama',
        },
    },
    {
        code: 'TINY-*',
        raw: 'cama matrimonial',
        expected: {
            es: 'cama matrimonial',
            en: 'double bed',
            de: 'Doppelbett',
            pt: 'cama de casal',
        },
    },
]

for (const c of REAL_CASES) {
    test(`formatBedConfig traduce correctamente ${c.code} en es/en/de/pt`, () => {
        for (const lang of ['es', 'en', 'de', 'pt']) {
            assert.equal(formatBedConfig(c.raw, makeT(lang), lang), c.expected[lang], `${c.code} (${lang})`)
        }
    })
}

test('formatBedConfig conserva compatibilidad con fixtures previos y entradas vacías', () => {
    assert.equal(formatBedConfig('1 matrimonial + 2 camas', makeT('en'), 'en'), '1 double bed + 2 single beds')
    assert.equal(formatBedConfig('1 matrimonial + 2 camas', makeT('de'), 'de'), '1 Doppelbett + 2 Einzelbetten')
    assert.equal(formatBedConfig('1 matrimonial + 2 camas', makeT('pt'), 'pt'), '1 cama de casal + 2 camas de solteiro')
    assert.equal(formatBedConfig('1 matrimonial + 1 litera + 1 sofá cama', makeT('en'), 'en'), '1 double bed + 1 bunk bed + 1 sofa bed')
    assert.equal(formatBedConfig('', makeT('en'), 'en'), '')
    assert.equal(formatBedConfig(null, makeT('en'), 'en'), '')
})
