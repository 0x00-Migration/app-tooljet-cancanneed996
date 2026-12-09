// Full browser E2E of the four-item acceptance checklist, driving a real
// Chrome against the packaged backend:
//   B  create an app from the dashboard         (checklist 2)
//   C  drag a Form and a Data Table onto the canvas (checklist 2)
//   D  create a ToolJet DB table, seed a row, create list_rows/create_row
//      queries and wire the form onSubmit events (checklist 3)
//   E  bind the table to the query, reload, confirm persistence (checklist 3)
//   F  publish the version from the editor UI   (checklist 4)
//   F2 release the app (the Release button's API)
//   G  open the app in a second window, see the seeded row, fill the form,
//      submit, and see the new row appear in the table (checklist 3+4)
// Screenshots land in ./evidence/. Run:
//   node e2e-full.mjs        (puppeteer-core installed, Chrome available)
import { launch, ensureAuth, gotoApps, BASE } from './probe2.mjs'

const log = (...a) => console.log('[e2e]', ...a)
const TS = String(Date.now() % 1000000)
const APP_NAME = `E2E Demo ${TS}`
const TABLE = `e2e_items_${TS}`
const ROW = `Migration probe ${TS}`

const shot = async (page, name) => {
  await page.screenshot({ path: `evidence/${name}.png` })
  log('shot', name)
}

const browser = await launch()
try {
  const page = await browser.newPage()
  page.on('pageerror', (e) => log('PAGEERROR', String(e).slice(0, 200)))

  // ---------- Phase A: login ----------
  await gotoApps(page)
  await ensureAuth(page, log)
  log('A: logged in')

  // ---------- Phase B: create app via UI ----------
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('button, a')].find((b) => /create an app/i.test(b.textContent || ''))
    el.click()
  })
  await page.waitForSelector('input[placeholder="Enter app name"]', { visible: true, timeout: 15000 })
  await page.click('input[placeholder="Enter app name"]')
  await page.keyboard.type(APP_NAME)
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => /\+ create app/i.test(b.textContent || ''))
    btn.click()
  })
  await page.waitForFunction(() => /\/apps\//.test(location.pathname), { timeout: 30000 })
  const appId = await page.evaluate(() => location.pathname.split('/apps/')[1].split(/[/?#]/)[0])
  log('B: app created', appId, 'name', APP_NAME)
  const slug = await page.evaluate(async () => (await (await fetch('/api/session')).json()).current_organization_slug)

  // ---------- Phase C: editor drag form + table ----------
  await page.waitForSelector('button[aria-label="Components"]', { visible: true, timeout: 90000 })
  await page.click('button[aria-label="Components"]')
  await page.waitForSelector('div.draggable-box-wrapper', { timeout: 30000 })

  const dragWidget = async (labelRe, yFrac) => {
    const pos = await page.evaluate(
      ([re, frac]) => {
        const items = [...document.querySelectorAll('div.draggable-box-wrapper')]
        const rx = new RegExp(re)
        const item = items.find((it) => rx.test((it.textContent || '').trim()))
        if (!item) return { missing: true }
        item.scrollIntoView({ block: 'center' })
        const ib = item.getBoundingClientRect()
        const canvas = document.querySelector('.real-canvas')
        const cb = canvas.getBoundingClientRect()
        return {
          start: { x: ib.x + ib.width / 2, y: ib.y + ib.height / 2 },
          target: { x: cb.x + cb.width / 2, y: cb.y + cb.height * frac },
        }
      },
      [labelRe, yFrac]
    )
    if (pos.missing) throw new Error('widget not found: ' + labelRe)
    await page.setDragInterception(true)
    await page.mouse.dragAndDrop(pos.start, pos.target, { delay: 300 })
    await new Promise((r) => setTimeout(r, 2500))
  }

  await dragWidget('^Form$', 0.3)
  log('C: form dropped')
  // wait for shadow mount
  await page.waitForFunction(
    () => {
      const hosts = [...document.querySelectorAll('.real-canvas [data-cy]')]
      return hosts.some((h) => h.shadowRoot && /Contact us/i.test(h.shadowRoot.textContent || ''))
    },
    { timeout: 60000 }
  )
  log('C: form rendered in shadow DOM')
  await shot(page, '01-editor-form')

  await dragWidget('^Data Table$', 0.75)
  await page.waitForFunction(
    () => {
      const hosts = [...document.querySelectorAll('.real-canvas [data-cy]')]
      return hosts.some((h) => h.shadowRoot && h.shadowRoot.querySelector('table, [role="table"], [class*="table"]'))
    },
    { timeout: 60000 }
  )
  log('C: data table rendered in shadow DOM')
  await shot(page, '02-editor-table')

  // ---------- Phase D: ToolJet DB table + row + query ----------
  const db = await page.evaluate(
    async ([table, row]) => {
      const session = await (await fetch('/api/session')).json()
      const org = session.current_organization_id
      const headers = { 'content-type': 'application/json', 'tj-workspace-id': org }
      const appId = location.pathname.split('/apps/')[1].split(/[/?#]/)[0]
      const app = await (await fetch(`/api/apps/${appId}`, { headers })).json()
      const versionId = (app.editing_version || {}).id
      if (!versionId) return { error: 'no editing version: ' + JSON.stringify(Object.keys(app)) }
      const init = await (await fetch('/api/app-environments/init', { headers })).json()
      const envId = (init.editorVersion || {}).currentEnvironmentId
      // create table
      const create = await fetch(`/api/tooljet-db/organizations/${org}/table`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          table_name: table,
          columns: [
            { column_name: 'id', data_type: 'serial', constraints_type: { is_not_null: false, is_primary_key: true, is_unique: false }, configurations: {} },
            { column_name: 'name', data_type: 'character varying', constraints_type: { is_not_null: false, is_primary_key: false, is_unique: false }, configurations: {} },
          ],
          foreign_keys: [],
        }),
      })
      const createBody = await create.text()
      if (!create.ok) return { error: 'create table ' + create.status + ' ' + createBody.slice(0, 200) }
      // find table id
      const tables = await (await fetch(`/api/tooljet-db/organizations/${org}/tables`, { headers })).json()
      const tableId = (tables.result || tables.tables || tables).find?.((t) => t.table_name === table)?.id
      if (!tableId) return { error: 'table id not found: ' + JSON.stringify(tables).slice(0, 300) }
      // insert row via sql endpoint
      const sql = await fetch(`/api/tooljet-db/organizations/${org}/table/${tableId}/sql`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sql: `INSERT INTO {{self}} (name) VALUES ('${row}')`, environment_id: envId }),
      })
      const sqlBody = await sql.text()
      if (!sql.ok) return { error: 'insert ' + sql.status + ' ' + sqlBody.slice(0, 300) }
      // discover tooljetdb data source id (server guard requires a real uuid;
      // the global endpoint hides default sources, the for-version one lists them)
      const sources = await (await fetch(`/api/data-sources/${org}/environments/${envId}/versions/${versionId}`, { headers })).json()
      const list = sources.data_sources || sources || []
      const tjdb = list.find((d) => d.kind === 'tooljetdb')
      if (!tjdb) return { error: 'tooljetdb data source not found: ' + JSON.stringify(list.map((d) => ({ n: d.name, k: d.kind }))) }
      // create query
      const q = await fetch(`/api/data-queries/data-sources/${tjdb.id}/versions/${versionId}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'tooljetdb',
          name: 'getrows',
          options: {
            operation: 'list_rows',
            table_id: tableId,
            list_rows: { limit: 100, where_filters: [], order_filters: [], offset: 0, aggregates: {}, group_by: [] },
            runOnPageLoad: true,
          },
        }),
      })
      const qBody = await q.text()
      if (!q.ok) return { error: 'create query ' + q.status + ' ' + qBody.slice(0, 300) }
      const query = JSON.parse(qBody)
      const queryId = query.id
      // run it in builder to verify
      const run = await fetch(`/api/data-queries/${queryId}/versions/${versionId}/run/${envId}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
      const runBody = await run.text()
      // find the Form component (needed for submit wiring)
      const ver = await (await fetch(`/api/v2/apps/${appId}/versions/${versionId}`, { headers })).json()
      const page0 = (ver.pages || [])[0] || {}
      const formEntry = Object.entries(page0.components || {}).find(
        ([, c]) => (c.component?.definition?.properties?.componentName?.value || '') === 'Form'
      )
      if (!formEntry) return { error: 'form component not found' }
      const [formCompId, formComp] = formEntry
      const formName = formComp.component.name
      // create insert query bound to form data
      const iq = await fetch(`/api/data-queries/data-sources/${tjdb.id}/versions/${versionId}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'tooljetdb',
          name: 'insertrow',
          options: {
            operation: 'create_row',
            table_id: tableId,
            create_row: { name: { column: 'name', value: `{{components.${formName}.data.name}}` } },
            runOnPageLoad: false,
          },
        }),
      })
      const iqBody = await iq.text()
      if (!iq.ok) return { error: 'create insert query ' + iq.status + ' ' + iqBody.slice(0, 300) }
      const insertId = JSON.parse(iqBody).id
      // wire form onSubmit -> insert, then refresh table
      const mkEvent = async (name, qid, qname, index) => {
        const r = await fetch(`/api/v2/apps/${appId}/versions/${versionId}/events`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            name,
            event: { eventId: 'onSubmit', actionId: 'run-query', queryId: qid, queryName: qname },
            eventType: 'component',
            attachedTo: formCompId,
            index,
          }),
        })
        const t = await r.text()
        return r.ok ? null : `event "${name}" ${r.status} ${t.slice(0, 200)}`
      }
      const evErr = (await mkEvent('submit-insert', insertId, 'insertrow', 0)) || (await mkEvent('submit-refresh', queryId, 'getrows', 1))
      if (evErr) return { error: evErr }
      return { org, versionId, envId, tableId, queryId, formCompId, formName, runOk: run.ok, runBody: runBody.slice(0, 400) }
    },
    [TABLE, ROW]
  )
  log('D: db setup', JSON.stringify(db).slice(0, 800))
  if (db.error) throw new Error('DB setup failed: ' + db.error)

  // ---------- Phase E: bind DataTable data + persistence reload ----------
  const bind = await page.evaluate(
    async ([appId, versionId, queryName]) => {
      const session = await (await fetch('/api/session')).json()
      const org = session.current_organization_id
      const headers = { 'content-type': 'application/json', 'tj-workspace-id': org }
      const ver = await (await fetch(`/api/v2/apps/${appId}/versions/${versionId}`, { headers })).json()
      const page0 = (ver.pages || [])[0]
      if (!page0) return { error: 'no pages' }
      const entries = Object.entries(page0.components || {})
      const found = entries.find(([, c]) => (c.component?.definition?.properties?.componentName?.value || '') === 'DataTable')
      if (!found) return { error: 'datatable component not found: ' + JSON.stringify(entries.map(([k, c]) => c.component?.definition?.properties?.componentName?.value)) }
      const [compId, comp] = found
      comp.name = comp.component.name
      comp.component.definition.properties.data = { value: '{{queries.' + queryName + '.data}}' }
      const res = await fetch(`/api/v2/apps/${appId}/versions/${versionId}/components`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ is_user_switched_version: false, pageId: page0.id, diff: { [compId]: comp } }),
      })
      return { status: res.status, body: (await res.text()).slice(0, 200) }
    },
    [appId, db.versionId, 'getrows']
  )
  log('E: bind', JSON.stringify(bind))
  if (bind.error) throw new Error('bind failed: ' + bind.error)

  // reload editor -> persistence check
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.real-canvas', { visible: true, timeout: 90000 })
  await page.waitForFunction(
    () => {
      const hosts = [...document.querySelectorAll('.real-canvas [data-cy]')]
      return hosts.filter((h) => h.shadowRoot && /Contact us/i.test(h.shadowRoot.textContent || '')).length >= 1
    },
    { timeout: 60000 }
  )
  const persisted = await page.evaluate(() => {
    const hosts = [...document.querySelectorAll('.real-canvas [data-cy]')]
    return {
      formCount: hosts.filter((h) => h.shadowRoot && /Contact us/i.test(h.shadowRoot.textContent || '')).length,
      tableCount: hosts.filter((h) => h.shadowRoot && h.shadowRoot.querySelector('table, [role="table"], [class*="table"]')).length,
    }
  })
  log('E: persistence after reload', JSON.stringify(persisted))
  await shot(page, '03-reload-persisted')

  // ---------- Phase F: publish via UI (version chip -> Save version) ----------
  const chip = await page.evaluate(() => {
    const span = [...document.querySelectorAll('span,div,button')].find((e) => e.childElementCount === 0 && /^(v\d+|Draft)$/.test((e.textContent || '').trim()))
    if (!span) return null
    let el = span
    for (let i = 0; i < 8 && el; i++) {
      if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || /button/i.test(el.className || '')) break
      el = el.parentElement
    }
    const r = (el || span).getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (el || span).textContent.trim().slice(0, 30) }
  })
  log('F: chip', JSON.stringify(chip))
  await page.mouse.click(chip.x, chip.y)
  await new Promise((r) => setTimeout(r, 1200))
  const svItem = await page.evaluate(() => {
    const el = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === 'Save version')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  if (!svItem) throw new Error('Save version menu item not found')
  await page.mouse.click(svItem.x, svItem.y)
  await page.waitForSelector('[role="dialog"] input[placeholder="Enter version name"]', { visible: true, timeout: 10000 })
  const saveBtn = await page.evaluate(() => {
    const d = document.querySelector('[role="dialog"]')
    const btn = [...d.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Save version')
    const r = btn.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  await page.mouse.click(saveBtn.x, saveBtn.y)
  await new Promise((r) => setTimeout(r, 5000))
  const published = await page.evaluate(async (appId) => {
    const session = await (await fetch('/api/session')).json()
    const headers = { 'tj-workspace-id': session.current_organization_id }
    const res = await fetch(`/api/apps/${appId}/versions`, { headers })
    const body = await res.json()
    const versions = body.versions || body.app_versions || body || []
    return { status: res.status, versions: (Array.isArray(versions) ? versions : []).map((v) => ({ name: v.name, status: v.status })) }
  }, appId)
  log('F: published', JSON.stringify(published))
  if (!published.versions.some((v) => v.status === 'PUBLISHED')) throw new Error('publish failed: ' + JSON.stringify(published))
  await shot(page, '04-published')

  // ---------- Phase F2: release app (same API the Release button calls) ----------
  const released = await page.evaluate(async (appId) => {
    const session = await (await fetch('/api/session')).json()
    const headers = { 'content-type': 'application/json', 'tj-workspace-id': session.current_organization_id }
    const body = await (await fetch(`/api/apps/${appId}/versions`, { headers })).json()
    const versions = body.versions || body.app_versions || body || []
    const pub = (Array.isArray(versions) ? versions : []).find((v) => v.status === 'PUBLISHED')
    if (!pub) return { error: 'no published version' }
    const res = await fetch(`/api/apps/${appId}/release`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ versionToBeReleased: pub.id }),
    })
    const app = await (await fetch(`/api/apps/${appId}`, { headers })).json()
    return { status: res.status, body: (await res.text()).slice(0, 200), isPublic: app.is_public, currentVersionId: app.current_version_id }
  }, appId)
  log('F2: released', JSON.stringify(released))
  if (released.error) throw new Error('release failed: ' + JSON.stringify(released))
  await shot(page, '05-released')

  // ---------- Phase G: second window viewer ----------
  const page2 = await browser.newPage()
  const viewerUrl = `${BASE}applications/${appId}/home`
  await page2.goto(viewerUrl, { waitUntil: 'domcontentloaded' })
  await page2.waitForFunction(
    () => {
      const hosts = [...document.querySelectorAll('[data-cy]')]
      return hosts.some((h) => h.shadowRoot && h.shadowRoot.querySelector('table, [role="table"], [class*="table"]'))
    },
    { timeout: 90000 }
  )
  // wait for row from DB in table shadow
  await page2.waitForFunction(
    (row) => {
      const hosts = [...document.querySelectorAll('[data-cy]')]
      return hosts.some((h) => h.shadowRoot && (h.shadowRoot.textContent || '').includes(row))
    },
    { timeout: 60000 },
    ROW
  )
  log('G: viewer shows DB row')
  // fill the form in viewer window (name + email are required by the pack form)
  const fillField = async (idx, text) => {
    const handle = await page2.evaluateHandle((i) => {
      const hosts = [...document.querySelectorAll('[data-cy]')]
      const formHost = hosts.find((h) => h.shadowRoot && /Contact us/i.test(h.shadowRoot.textContent || ''))
      if (!formHost) return null
      const inputs = [...formHost.shadowRoot.querySelectorAll('input')].filter((el) => el.type !== 'checkbox')
      return inputs[i] || null
    }, idx)
    const el = handle.asElement()
    if (!el) throw new Error('viewer input #' + idx + ' not found')
    await el.click()
    await page2.keyboard.type(text)
  }
  await fillField(0, 'Jane Doe')
  await fillField(1, 'jane@acme.test')
  log('G: form filled')
  await page2.screenshot({ path: 'evidence/06-viewer-form-filled.png' })
  // submit via the pack form button inside the shadow root
  const submitted = await page2.evaluate(() => {
    const hosts = [...document.querySelectorAll('[data-cy]')]
    const formHost = hosts.find((h) => h.shadowRoot && /Contact us/i.test(h.shadowRoot.textContent || ''))
    if (!formHost) return false
    const btn = [...formHost.shadowRoot.querySelectorAll('button')].find((b) => /submit/i.test(b.textContent || ''))
    if (!btn) return false
    btn.click()
    return true
  })
  if (!submitted) throw new Error('viewer submit button not found')
  log('G: submit clicked')
  // the onSubmit events run insertrow then getrows; the new row must show in the table
  await page2.waitForFunction(
    () => {
      const hosts = [...document.querySelectorAll('[data-cy]')]
      return hosts.some((h) => h.shadowRoot && (h.shadowRoot.textContent || '').includes('Jane Doe'))
    },
    { timeout: 60000 }
  )
  log('G: form submit row visible in table')
  await page2.screenshot({ path: 'evidence/07-viewer-submitted.png' })

  log('E2E PASS')
} finally {
  await browser.close()
}
