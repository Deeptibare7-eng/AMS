// Unit tests for the HR Email Upload (node:test, no DB required): reading the HTML Outlook keeps
// inside the RTF body, and extracting joinee details from the usual shapes of HR joining mails.
const { test, describe } = require('node:test');
const assert = require('node:assert');

const { rtfToHtml, parseHtml, readMsg } = require('../src/core/mailMessage');
const HR = require('../src/services/hrEmailService');

const LOCATIONS = ['CT Bangalore', 'CT Bangalore SEZ', 'CT Chennai', 'CT Mindspace-1', 'CT Mindspace-2', 'CT Powai',
  'CT Pune Qubix SEZ1', 'Pune (E) - EON', 'Hyderabad', 'Wilco Source Hyderabad', 'Gurugram', 'CT USA']
  .map((name, i) => ({ id: i + 1, name }));
const idOf = name => LOCATIONS.find(l => l.name === name).id;
const extract = message => HR.candidatesFor(HR.extractJoinees(message), LOCATIONS);

describe('mailMessage', () => {
  test('unwraps HTML encapsulated in RTF (htmltag groups, \\htmlrtf, escapes)', () => {
    const rtf = String.raw`{\rtf1\ansi\ansicpg1252\fromhtml1 \deff0{\fonttbl{\f0\fswiss Arial;}}` +
      String.raw`{\*\htmltag19 <html>}{\*\htmltag34 <body>}\htmlrtf {\htmlrtf0 ` +
      String.raw`{\*\htmltag64 <table>}{\*\htmltag64 <tr>}{\*\htmltag64 <td>}Employee Name{\*\htmltag72 </td>}` +
      String.raw`{\*\htmltag64 <td>}Ren\'e9e D` + '\\u8217?' + String.raw`Souza{\*\htmltag72 </td>}{\*\htmltag72 </tr>}{\*\htmltag72 </table>}` +
      String.raw`\htmlrtf }\htmlrtf0 {\*\htmltag50 </body>}{\*\htmltag27 </html>}}`;
    const html = rtfToHtml(rtf);
    assert.ok(html.includes('<table>') && html.includes('<td>Employee Name</td>'));
    assert.deepStrictEqual(parseHtml(html).tables, [[['Employee Name', 'Renée D’Souza']]]);
  });

  test('returns null for RTF that does not carry HTML', () => {
    assert.strictEqual(rtfToHtml(String.raw`{\rtf1\ansi Hello\par}`), null);
  });

  test('rejects files that are not Outlook messages', () => {
    assert.throws(() => readMsg(Buffer.alloc(1024, 1)), /not an Outlook message file/);
  });

  test('parseHtml keeps nested tables separate and decodes entities', () => {
    const p = parseHtml('<table><tr><td>Hi&nbsp;team<table><tr><th>Name</th><th>DOJ</th></tr><tr><td>A&amp;B</td><td>1 Dec 2026</td></tr></table></td></tr></table>');
    assert.deepStrictEqual(p.tables[0], [['Name', 'DOJ'], ['A&B', '1 Dec 2026']]);
    assert.deepStrictEqual(p.tables[1], [['Hi team']]);
  });
});

describe('extractJoinees', () => {
  test('header-row table: one joinee per row, personal email ignored', () => {
    const html = `<p>Dear IT team, please arrange assets for the joinees below.</p>
      <table><tr><th>Sr No</th><th>Employee Name</th><th>Employee ID</th><th>Designation</th><th>Employment Location</th>
        <th>CT Email ID</th><th>Personal Email ID</th><th>Date of Joining</th><th>Department</th></tr>
      <tr><td>1</td><td>Asha Rao</td><td>12030001</td><td>Senior Consultant</td><td>Bangalore</td>
        <td>asha.rao@citiustech.com</td><td>asha@gmail.com</td><td>16-Nov-2026</td><td>Healthcare BU</td></tr>
      <tr><td>2</td><td>Rahul Mehta</td><td>12030002</td><td>Software Engineer</td><td>Mumbai</td>
        <td>rahul.mehta@citiustech.com</td><td>r@yahoo.com</td><td>Monday, 23rd November 2026</td><td>Data</td></tr></table>`;
    const [a, b] = extract({ html, text: '' });
    assert.strictEqual(a.name, 'Asha Rao');
    assert.strictEqual(a.ct_id, 'asha.rao@citiustech.com'); // the CT email ID is the employee ID
    assert.strictEqual(a.date_defaulted, false);
    assert.strictEqual(a.designation, 'Consultant'); // alias → the laptop rule's designation
    assert.strictEqual(a.date_of_joining, '2026-11-16');
    assert.strictEqual(a.location_id, idOf('CT Bangalore')); // one stock site: preselected
    assert.deepStrictEqual(a.extras, [['Department', 'Healthcare BU']]);
    assert.deepStrictEqual(a.missing, []);
    assert.strictEqual(b.date_of_joining, '2026-11-23');
    assert.strictEqual(b.designation, 'Engineer');
    assert.strictEqual(b.location_id, null); // Mumbai = Powai or Mindspace: the reviewer chooses
    assert.deepStrictEqual(b.location_match.candidates.sort(), [idOf('CT Mindspace-1'), idOf('CT Mindspace-2'), idOf('CT Powai')].sort());
    assert.deepStrictEqual(b.missing, []); // given in the email, only the office needs choosing
  });

  test('label/value table: one joinee per value column', () => {
    const html = `<table>
      <tr><td>Name of the Employee</td><td>Priya Nair</td><td>Karan Shah</td></tr>
      <tr><td>Emp Code</td><td>C-7781</td><td>C-7782</td></tr>
      <tr><td>Designation</td><td>AVP</td><td>Fresher</td></tr>
      <tr><td>Work Location</td><td>Pune - EON</td><td>Hyderabad</td></tr>
      <tr><td>Employment Type</td><td>Full Time</td><td>Contract</td></tr>
      <tr><td>DOJ</td><td>01/12/2026</td><td>2026-12-07</td></tr>
      <tr><td>Reporting Manager</td><td>S. Iyer</td><td>M. Das</td></tr></table>`;
    const [p, k] = extract({ html, text: '' });
    assert.strictEqual(p.name, 'Priya Nair');
    assert.strictEqual(p.ct_id, 'C-7781'); // no email in the mail: the employee code
    assert.strictEqual(p.location_id, idOf('Pune (E) - EON'));
    assert.strictEqual(p.employment_status, 'Employee');
    assert.strictEqual(p.date_of_joining, '2026-12-01'); // dd/mm/yyyy
    assert.strictEqual(k.employment_status, 'Contractor');
    assert.strictEqual(k.location_id, idOf('Hyderabad')); // not Wilco Source Hyderabad
    assert.deepStrictEqual(k.extras, [['Reporting Manager', 'M. Das']]);
  });

  test('"Label: value" text blocks, several joinees in one mail', () => {
    const text = `Hi Team,\n\nPlease find the joining details:\n\nEmployee Name: Meera Pillai\nEmployee ID: 12030010\n` +
      `Designation: Senior Director\nEmployment Location: CT Powai\nCT Email ID: meera.pillai@citiustech.com\n` +
      `Date of Joining: November 30, 2026\nCurrent Location: Kochi\n\nEmployee Name: Vikram Joshi\nEmployee ID: 12030011\n` +
      `Designation: Consultant\nEmployment Location: Gurgaon\nDate of Joining: 30/11/2026\n\nRegards,\nHR Operations\n` +
      `From: HR Ops <hr.ops@citiustech.com>\nSent: 02 November 2026 10:00`;
    const [m, v] = extract({ text, html: null });
    assert.strictEqual(m.name, 'Meera Pillai');
    assert.strictEqual(m.designation, 'Senior Director');
    assert.strictEqual(m.location_id, idOf('CT Powai'));
    assert.strictEqual(m.found.location, 'CT Powai'); // "Current Location" (home city) is not taken
    assert.strictEqual(m.date_of_joining, '2026-11-30');
    assert.strictEqual(v.ct_id, '12030011');
    assert.strictEqual(v.location_id, idOf('Gurugram'));
    assert.strictEqual(v.date_of_joining, '2026-11-30');
  });

  test('Outlook plain text of a table (each cell on its own line)', () => {
    const text = 'Employee Name\nNeha Gupta\nEmployee ID\n12030020\nDesignation\nEngineer\nEmployment Location\nChennai\nDate of Joining\n9 Dec 2026';
    const [n] = extract({ text, html: null });
    assert.strictEqual(n.name, 'Neha Gupta');
    assert.strictEqual(n.ct_id, '12030020');
    assert.strictEqual(n.location_id, idOf('CT Chennai'));
    assert.strictEqual(n.date_of_joining, '2026-12-09');
  });

  test('table and text of the same mail merge into one joinee', () => {
    const html = '<table><tr><td>Employee Name</td><td>Asha Rao</td></tr><tr><td>Employee ID</td><td>12030001</td></tr></table>';
    const text = 'Employee Name: Asha Rao\nEmployee ID: 12030001\nDesignation: Engineer\nDate of Joining: 2026-11-16';
    const rows = extract({ html, text });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].designation, 'Engineer');
    assert.strictEqual(rows[0].date_of_joining, '2026-11-16');
  });

  test('a mail without joinee details gives no rows', () => {
    assert.deepStrictEqual(extract({ text: 'Hi,\nPlease find the invoice attached.\nRegards', html: '<p>Hi</p>' }), []);
  });

  test('no date of joining in the mail: defaults to the upload date, not reported missing', () => {
    const text = 'Employee Name: Kiran Rao\nCT Email ID: kiran.rao@citiustech.com\nDesignation: Engineer\nEmployment Location: Noida';
    const [k] = HR.candidatesFor(HR.extractJoinees({ text, html: null }), LOCATIONS, { uploadDate: '2026-11-03' });
    assert.strictEqual(k.date_of_joining, '2026-11-03');
    assert.strictEqual(k.date_defaulted, true);
    assert.ok(!k.missing.includes('Date of Joining'));
  });

  test('the one CT Email ID / Employee ID field is saved as Employee ID (and email when it is one)', () => {
    const [e, n] = HR.rowsFromVerified([
      { ct_id: ' Kiran.Rao@CitiusTech.com ', name: 'Kiran Rao', designation: 'Engineer', location_id: 3, employment_status: 'Employee', date_of_joining: '2026-11-03' },
      { ct_id: '12030020', name: 'Neha Gupta' }
    ]);
    assert.strictEqual(e.employee_id, 'kiran.rao@citiustech.com');
    assert.strictEqual(e.email, 'kiran.rao@citiustech.com');
    assert.strictEqual(e.location_id, 3);
    assert.strictEqual(n.employee_id, '12030020');
    assert.strictEqual(n.email, '');
  });
});

describe('field labels and values', () => {
  test('labels map to the right field', () => {
    const cases = {
      'Employee Name': 'name', 'Candidate Name': 'name', Name: 'name', 'Reporting Manager': 'extra', 'Manager Email': null,
      'CT Email ID': 'email', 'Official Email Id': 'email', 'Personal Email ID': null, 'Emp. ID': 'employee_id',
      'Employee No.': 'employee_id', 'Date of Joining (Tentative)': 'date_of_joining', 'Joining Location': 'location',
      'Reporting Location': 'location', 'Current Location': null, 'Employment Type': 'employment_status', 'Role': 'designation'
    };
    for (const [label, field] of Object.entries(cases)) assert.strictEqual(HR.fieldOf(label), field, label);
  });

  test('dates in the formats HR writes', () => {
    assert.strictEqual(HR.parseDate('16th Nov 2026'), '2026-11-16');
    assert.strictEqual(HR.parseDate('Monday, 16 November, 2026'), '2026-11-16');
    assert.strictEqual(HR.parseDate('Nov 16, 2026'), '2026-11-16');
    assert.strictEqual(HR.parseDate('16.11.26'), '2026-11-16');
    assert.strictEqual(HR.parseDate('31/02/2026'), null);
    assert.strictEqual(HR.parseDate('next Monday'), null);
  });

  test('location matching', () => {
    assert.strictEqual(HR.matchLocation('ct mindspace-2', LOCATIONS).location_id, idOf('CT Mindspace-2'));
    assert.strictEqual(HR.matchLocation('Pune', LOCATIONS).how, 'ambiguous');
    assert.strictEqual(HR.matchLocation('Pune Qubix', LOCATIONS).location_id, idOf('CT Pune Qubix SEZ1'));
    assert.strictEqual(HR.matchLocation('Bengaluru', LOCATIONS).location_id, idOf('CT Bangalore'));
    assert.strictEqual(HR.matchLocation('CitiusTech Bangalore SEZ1', LOCATIONS).location_id, idOf('CT Bangalore SEZ'));
    assert.strictEqual(HR.matchLocation('CitiusTech SEZ3', LOCATIONS).location_id, null);
    assert.strictEqual(HR.matchLocation('Kolkata', LOCATIONS).how, 'none');
  });
});
