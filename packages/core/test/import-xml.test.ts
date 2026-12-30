import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/data.js';
import { importTable, importTestRailXml } from '../src/import.js';
import { parseSuite } from '../src/load.js';
import { parseXml } from '../src/xml.js';

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<!-- exported -->
<suite>
  <id>S1</id>
  <name>Shop &amp; Checkout</name>
  <sections>
    <section>
      <name>Login</name>
      <cases>
        <case>
          <id>C101</id>
          <title>Valid login</title>
          <type>Functional</type>
          <priority>High</priority>
          <references>JIRA-1</references>
          <custom>
            <preconds>User &quot;dana&quot; exists</preconds>
            <steps_separated>
              <step><index>1</index><content>Navigate to /login</content><expected></expected></step>
              <step><index>2</index><content><![CDATA[Click "Sign in"<br/>with valid data]]></content><expected>1. The text "Welcome" is displayed&#10;2. URL contains /home</expected></step>
            </steps_separated>
          </custom>
        </case>
      </cases>
      <sections>
        <section>
          <name>Password reset</name>
          <cases>
            <case>
              <id>102</id>
              <title>Text template</title>
              <priority>Medium</priority>
              <custom>
                <steps>1. Navigate to /reset
2. Click "Send"</steps>
                <expected>The text "Sent" is displayed</expected>
              </custom>
            </case>
            <case>
              <id>C103</id>
              <title>Exploratory</title>
              <custom><mission>Explore the reset flow</mission></custom>
            </case>
          </cases>
        </section>
      </sections>
    </section>
  </sections>
</suite>`;

describe('xml reader', () => {
  it('reads elements, attributes, CDATA, entities and ignores comments', () => {
    const n = parseXml('<?xml version="1.0"?><!-- c --><a x="1 &amp; 2"><b>t&lt;1</b><c/><![CDATA[<raw>]]></a>');
    expect(n.name).toBe('a');
    expect(n.attrs.x).toBe('1 & 2');
    expect(n.children.map((c) => c.name)).toEqual(['b', 'c']);
    expect(n.children[0]!.text).toBe('t<1');
    expect(n.text).toBe('<raw>');
  });
  it('rejects broken documents', () => {
    expect(() => parseXml('<a><b></a>')).toThrow(/Invalid XML/);
    expect(() => parseXml('<a>')).toThrow(/not closed/);
    expect(() => parseXml('')).toThrow(/no root/);
  });
});

describe('TestRail XML import', () => {
  const r = importTestRailXml(XML, 'export.xml');
  const suite = parseSuite(r.yaml);

  it('turns cases into tests with sections as tags, normalized priority and ids', () => {
    expect(r.format).toBe('testrail-xml');
    expect(suite.suite).toBe('Shop & Checkout');
    expect(suite.tests.map((t) => t.id)).toEqual(['C101', 'C102']);
    expect(suite.tests[0]).toMatchObject({ title: 'Valid login', priority: 'high', tags: ['Login', 'Functional'] });
    expect(suite.tests[1]).toMatchObject({ priority: 'medium', tags: ['Login', 'Password-reset'] });
  });

  it('maps separated steps and expected results, and the text template', () => {
    expect(suite.tests[0]!.steps).toEqual(['Navigate to /login', { step: 'Click "Sign in" with valid data', expect: ['The text "Welcome" is displayed', 'URL contains /home'] }]);
    expect(suite.tests[1]!.steps).toEqual(['Navigate to /reset', { step: 'Click "Send"', expect: 'The text "Sent" is displayed' }]);
  });

  it('writes preconditions as comments and warns about what it skipped', () => {
    expect(r.yaml).toContain('# Precondition (not compiled, check it):');
    expect(r.yaml).toContain('User "dana" exists');
    const w = r.warnings.join('\n');
    expect(w).toContain('Preconditions were written as comments');
    expect(w).toContain('exploratory');
    expect(w).toContain('references "JIRA-1"');
  });

  it('refuses XML that is not a TestRail export', () => {
    expect(() => importTestRailXml('<project><x/></project>', 'x.xml')).toThrow(/not a TestRail export/);
    expect(() => importTestRailXml('<suite><sections/></suite>', 'x.xml')).toThrow(/No <case>/);
  });
});

describe('Xray CSV import', () => {
  it('reads Summary / Action / Data / Expected Result / Labels with a step per row', () => {
    const rows = parseCsv(`Summary,Test Type,Action,Data,Expected Result,Priority,Labels
Login works,Manual,"Open ""/login""",,,Highest,smoke
,,"Enter the email",a@b.com,,,
,,"Click ""Sign in""",,"The text ""Welcome"" is displayed",,
`);
    const r = importTable(rows, 'xray.csv');
    expect(r.columns).toMatchObject({ title: 'Summary', step: 'Action', data: 'Data', expected: 'Expected Result', priority: 'Priority', tags: 'Labels' });
    const t = parseSuite(r.yaml).tests[0]!;
    expect(t).toMatchObject({ id: 'TC-001', priority: 'critical', tags: ['smoke'] });
    expect(t.steps).toEqual(['Open "/login"', 'Enter the email (data: a@b.com)', { step: 'Click "Sign in"', expect: 'The text "Welcome" is displayed' }]);
  });

  it('reads TestRail CSV column names', () => {
    const rows = parseCsv('ID,Title,Priority,Steps (Step),Steps (Expected Result)\nC5,Open home,Low,Open /,Home is displayed\n');
    const r = importTable(rows, 'tr.csv');
    expect(r.columns).toMatchObject({ step: 'Steps (Step)', expected: 'Steps (Expected Result)' });
  });
});
