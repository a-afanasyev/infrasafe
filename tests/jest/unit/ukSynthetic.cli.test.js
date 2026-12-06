// src/cli/uk-synthetic.js — синтетика для совместной проверки с УК. Тест держит
// две вещи: разбор аргументов отклоняет мусор до похода в БД, и payload
// собирается БОЕВЫМ builder'ом с полями, которые УК проверяет в сценариях.

jest.mock('../../../src/config/database', () => ({ query: jest.fn(), init: jest.fn(), close: jest.fn() }));
jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn()
}));

const { parseArgs, buildAlertData, run } = require('../../../src/cli/uk-synthetic');
const forwarder = require('../../../src/services/uk/alertForwarder');

const CHAIN = '11111111-2222-4333-8444-555555555555';
const BUILDING = { building_id: 14, external_id: 'bac1c6fc-1ec4-9497-42c6-e5001e27df70' };
const RULE = { uk_urgency: 'high', reopen_urgency_bump: true };

const body = (scenario, extra = []) => {
    const opts = parseArgs([scenario, '--chain', CHAIN, ...extra]);
    const json = forwarder._buildAlertEventBody(buildAlertData(opts), BUILDING, 'evt-1', RULE, {
        engineerRequired: scenario === 'engineer'
    });
    return JSON.parse(json);
};

describe('uk-synthetic parseArgs', () => {
    test('defaults per scenario', () => {
        expect(parseArgs(['reopen'])).toMatchObject({
            building: 14, type: 'LEAK_DETECTED', severity: 'CRITICAL', sequence: 2, dryRun: true, wait: 120
        });
        expect(parseArgs(['engineer']).sequence).toBe(3);
        expect(parseArgs(['reopen']).chain).toMatch(/^[0-9a-f-]{36}$/);
    });

    test.each([
        [[]],
        [['bogus']],
        [['reopen', '--chain', 'not-a-uuid']],
        [['reopen', '--severity', 'INFO']],
        [['reopen', '--sequence', '0']],
        [['reopen', '--building', '-1']],
        [['reopen', '--wat', '1']],
        [['reopen', '--building']],
        [['reopen', '--send', '--dry-run']]
    ])('rejects %j', (argv) => {
        expect(() => parseArgs(argv)).toThrow();
    });
});

describe('uk-synthetic payload (real builder)', () => {
    test('engineer: alert.engineer_required, no category override, critical', () => {
        const { event, alert } = body('engineer');
        expect(event).toBe('alert.engineer_required');
        expect(alert.uk_category_override).toBeNull();
        expect(alert.uk_urgency_override).toBe('critical');
        expect(alert.engineer_required_reason).toBe('max_reopens_per_24h');
        expect(alert.reopen_sequence).toBe(3);
        expect(alert.reopen_chain_id).toBe(CHAIN);
        expect(alert.external_id).toBe(BUILDING.external_id);
        expect(alert.message).toMatch(/^\[ТЕСТ ИНТЕГРАЦИИ\]/);
    });

    test('reopen: alert.created with sequence 2, chain, related request, bumped urgency', () => {
        const { event, alert } = body('reopen', ['--related', '261027-001']);
        expect(event).toBe('alert.created');
        expect(alert.reopen_sequence).toBe(2);
        expect(alert.reopen_chain_id).toBe(CHAIN);
        expect(alert.related_request_number).toBe('261027-001');
        expect(alert.uk_category_override).toBeNull();
        expect(alert.uk_urgency_override).toBe('critical'); // high + reopen bump
    });

    test('synthetic alert_id stays above the real-id range', () => {
        expect(buildAlertData(parseArgs(['reopen'])).alert_id).toBeGreaterThanOrEqual(900000000);
    });
});

// [C-2] Синтетика уходит в живую УК — по умолчанию она только печатает payload,
// отправка требует явного --send, а цель печатается ДО постановки в outbox.
describe('[C-2] uk-synthetic: dry-run по умолчанию, --send явно', () => {
    const db = require('../../../src/config/database');
    const AlertRule = require('../../../src/models/AlertRule');
    const UkOutbox = require('../../../src/models/UkOutbox');
    const ORIGINAL_URL = process.env.UK_API_URL;

    beforeEach(() => {
        process.env.UK_API_URL = 'https://uk.example.com';
        db.query.mockResolvedValue({ rows: [{ building_id: 14, name: 'QA', external_id: BUILDING.external_id }] });
        jest.spyOn(AlertRule, 'findByTypeAndSeverity').mockResolvedValue(RULE);
        jest.spyOn(UkOutbox, 'enqueue').mockResolvedValue({ id: 1 });
    });
    afterEach(() => {
        jest.restoreAllMocks();
        if (ORIGINAL_URL === undefined) delete process.env.UK_API_URL;
        else process.env.UK_API_URL = ORIGINAL_URL;
    });

    test('--send включает отправку, --dry-run принимается как явный no-op', () => {
        expect(parseArgs(['reopen', '--send']).dryRun).toBe(false);
        expect(parseArgs(['reopen', '--dry-run']).dryRun).toBe(true);
    });

    test('без --send в outbox ничего не кладётся, но цель напечатана', async () => {
        const lines = [];
        await run(parseArgs(['reopen', '--wait', '0']), (l) => lines.push(l));
        expect(UkOutbox.enqueue).not.toHaveBeenCalled();
        expect(lines.join('\n')).toMatch(/uk\.example\.com/);
    });

    test('--send: хост цели печатается до постановки в outbox', async () => {
        const lines = [];
        UkOutbox.enqueue.mockImplementation(async () => {
            lines.push('<enqueue>');
            return { id: 1 };
        });
        await run(parseArgs(['reopen', '--send', '--wait', '0']), (l) => lines.push(l));
        const target = lines.findIndex((l) => l.includes('uk.example.com'));
        expect(target).toBeGreaterThanOrEqual(0);
        expect(target).toBeLessThan(lines.indexOf('<enqueue>'));
    });

    test('--send без UK_API_URL — отказ до outbox', async () => {
        delete process.env.UK_API_URL;
        await expect(run(parseArgs(['reopen', '--send', '--wait', '0']), () => {}))
            .rejects.toThrow(/UK_API_URL/);
        expect(UkOutbox.enqueue).not.toHaveBeenCalled();
    });
});
