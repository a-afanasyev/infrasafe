/**
 * @jest-environment jsdom
 *
 * [S-PERIM-14] Редактор линий подставлял значения из API (имя, описание,
 * кабель, контакт, примечания…) в шаблон формы как есть. DOMPurify стоит
 * после шаблона и пропускает `id`/`class`/`style`, поэтому имя вида
 * `x" id="…" style="…` перекрывало чужой элемент или страницу, а
 * `</textarea>…` выходило из поля. Теперь каждое значение экранируется до
 * шаблона, и поле показывает ровно сохранённую строку.
 */

window.DOMSecurity = require('../../../../public/utils/domSecurity.js');
const { InfrastructureLineEditor } = require('../../../../public/infrastructure-line-editor.js');

const BREAKOUT = 'x" id="pwn" style="position:fixed';
const TEXT_BREAKOUT = '</textarea><div id="pwn-text">';

function render(lineType, existingData) {
    const editor = new InfrastructureLineEditor({ lineType, apiEndpoint: '/api/lines', lineId: 1, existingData });
    const box = document.createElement('div');
    box.innerHTML = editor.createModalHTML();
    return box;
}

afterEach(() => { document.body.innerHTML = ''; });

test.each([
    ['electricity', 'line-name', 'name'],
    ['electricity', 'line-voltage', 'voltage_kv'],
    ['electricity', 'line-cable-type', 'cable_type'],
    ['electricity', 'line-commissioning-year', 'commissioning_year'],
    ['ХВС', 'line-diameter', 'diameter_mm'],
    ['ХВС', 'line-pressure', 'pressure_rating'],
    ['ХВС', 'line-maintenance-contact', 'maintenance_contact'],
])('%s: значение %s не выходит из атрибута', (lineType, id, field) => {
    const box = render(lineType, { [field]: BREAKOUT });

    expect(box.querySelector('#pwn')).toBeNull();
    const input = box.querySelector(`#${id}`);
    expect(input).not.toBeNull();
    expect(input.getAttribute('value')).toBe(BREAKOUT);
});

test('дата установки не выходит из атрибута', () => {
    // Без «T» split('T')[0] возвращает строку целиком.
    const box = render('ГВС', { installation_date: BREAKOUT });

    expect(box.querySelector('#pwn')).toBeNull();
    expect(box.querySelector('#line-installation-date').getAttribute('value')).toBe(BREAKOUT);
});

test.each([
    ['electricity', 'line-description', 'description'],
    ['ХВС', 'line-notes', 'notes'],
])('%s: текст %s не выходит из textarea', (lineType, id, field) => {
    const box = render(lineType, { [field]: TEXT_BREAKOUT });

    expect(box.querySelector('#pwn-text')).toBeNull();
    expect(box.querySelector(`#${id}`).value).toBe(TEXT_BREAKOUT);
});
