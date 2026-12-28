import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { foldExcessModelTurns } from '../src/session-adapter.cjs'
import { historyStore } from '../src/history.mjs'
import { trace } from '../web/ui.js'

const replies = n => Array.from({ length: n }, (_, i) => ({ role: 'assistant', content: 'reply-' + i }))
const request = {
  profileId: 'a',
  providerId: 'b',
  revision: 3,
  mode: 'combined',
  durationMs: 50,
  timeline: [],
  usage: { input: 1, output: 2, source: 'provider', priced: false },
}
function review(n, limit = 80) {
  const result = foldExcessModelTurns({ input: replies(n) }, limit)
  return {
    original: n,
    forwarded: result.providerTurns,
    folded: result.folded,
    keepTurns: limit,
    reason: result.folded ? 'lossless' : 'unchanged',
    audit: result.audit,
  }
}
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'turnsafe-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const route = {
    profile: { id: 'a', keepTurns: 80, foldStyle: 'lossless' },
    provider: { id: 'b', account: 'demo' },
    headers: {},
    keyId: 'k',
  }
  return { dir, route, store: historyStore(dir) }
}

test('History follows estimated cost and uses a closed disclosure for zero, seven and eighty turns', () => {
  for (const n of [0, 7, 80]) {
    const html = trace({ ...request, history: review(n) })
    assert.ok(html.indexOf('Estimated cost') < html.indexOf('<details class="history-details">'))
    assert.ok(html.includes(`${n} → ${n} turns`))
    assert.match(html, /No folding needed/)
    assert.doesNotMatch(html, /items converted|100%|<details[^>]* open/)
    if (!n) assert.match(html, /no previous assistant replies/)
  }
  assert.doesNotMatch(trace({ ...request, mode: 'relaydesk' }), /history-details/)
})

test('the displayed rolling window uses actual counts and the request’s own target', () => {
  for (const [total, limit, folded] of [
    [81, 80, 1],
    [161, 80, 81],
    [189, 80, 109],
    [19, 6, 13],
  ]) {
    const h = review(total, limit)
    const html = trace({
      ...request,
      history: h,
      timeline: [
        {
          engine: 'TurnSafe',
          event: 'lossless',
          original: total,
          forwarded: h.forwarded,
          items: h.folded,
          ms: 70,
        },
      ],
    })
    assert.ok(html.includes(`${total} → ${limit} turns`))
    assert.ok(html.includes(`Folded ${folded} turn`))
    assert.ok(html.includes(`${folded} of ${folded} (100%)`))
    assert.match(html, /Time since request started/)
    assert.doesNotMatch(html, /lossless/)
    if (total === 189) assert.match(html, /1 full \+ 29 more/)
    if (total === 19) assert.match(html, /2 full \+ 1 more/)
  }
})

test('standalone explains its window with actual counts and labels an over-target window', t => {
  const { route, store } = setup(t)
  const render = (input, keepTurns) => {
    let history
    store
      .begin({
        ...route,
        profile: { ...route.profile, standaloneFolding: true, keepTurns },
        body: { input },
        call: {
          history: h => {
            history = h
          },
        },
      })
      .finish(true)
    return trace({ ...request, history })
  }
  const items = [
    ...replies(9),
    { type: 'mcp_list_tools', tools: [] },
    { type: 'reasoning', encrypted_content: 'private' },
    ...replies(4),
  ]
  const html = render(items, 6)
  assert.match(html, /4 turns \+ 1 reasoning item \+ 1 MCP tool list/)
  assert.match(html, /6 of 6/)
  assert.doesNotMatch(html, /private|Equivalent in windows|Linked tool calls/)
  const small = render([...replies(8), { type: 'reasoning', summary: 'summary' }], 4)
  assert.match(small, /5 \(target 4\)/)
  assert.match(small, /at least four/)
  const fresh = render(['hello'], 80)
  assert.match(fresh, /No folding needed/)
  assert.doesNotMatch(fresh, /Recent window used|Structured items in this request/)
})

test('incremental history never implies a fresh session or a known total', () => {
  const html = trace({ ...request, history: { ...review(0), incremental: true, reason: 'incremental' } })
  assert.match(html, /Partial history/)
  assert.doesNotMatch(html, /0 → 0|No folding needed|history-counts|Rolling window/)
  const long = trace({
    ...request,
    history: { ...review(80), original: 85, forwarded: 85, incremental: true },
  })
  assert.doesNotMatch(long, /Linked tool calls|history-counts/)
})

test('legacy rows use labelled live session data and only matching profile revisions', () => {
  const history = { original: 189, forwarded: 79, folded: 306, reason: 'lossless', session: 'local' }
  const sessions = [{ id: 'local', profileId: 'a', providerId: 'b', folds: 22, requests: 26 }]
  const config = { revision: 3, profiles: [{ id: 'a', keepTurns: 80 }] }
  const html = trace({ ...request, history }, sessions, config)
  assert.match(html, /22 of 26/)
  assert.match(html, /80 turns/)
  assert.match(html, /Linked tool calls/)
  assert.match(html, /no recorded breakdown/)
  assert.doesNotMatch(html, /text parts kept|100%/i)
  config.revision++
  const changed = trace({ ...request, history }, [], config)
  assert.doesNotMatch(changed, /Rolling window|22 of 26|1 full/)
})

test('summaries policy distinguishes summaries, encrypted omissions, media and tool text', () => {
  const recent = { type: 'reasoning', encrypted_content: 'RECENT_ENCRYPTED' }
  const input = [
    { role: 'user', content: 'PRIVATE_USER' },
    { type: 'reasoning', summary: [{ text: 'PRIVATE_SUMMARY' }], encrypted_content: 'PRIVATE_ONE' },
    { type: 'reasoning', encrypted_content: 'PRIVATE_TWO' },
    { type: 'reasoning', summary: 'PRIVATE_BRIEF' },
    {
      role: 'assistant',
      content: [
        { type: 'output_text', text: 'hello 🌙' },
        { type: 'input_image', image_url: 'data:image/png;base64,PRIVATE_MEDIA' },
        { type: 'audio' },
        { type: 'input_file', file_data: 'PRIVATE_FILE' },
      ],
    },
    { type: 'custom_tool_call', call_id: 'cid', input: 'PRIVATE_ARGUMENT' },
    {
      type: 'custom_tool_call_output',
      call_id: 'cid',
      output: [
        { type: 'output_text', text: 'PRIVATE_RESULT' },
        { type: 'input_image', file_id: 'PRIVATE_ID' },
        'last',
      ],
    },
    recent,
    ...replies(4),
  ]
  const result = foldExcessModelTurns({ input }, 4, 70, 'lossless', 'summaries')
  assert.equal(result.folded, 6)
  assert.equal(result.providerTurns, 4)
  assert.deepEqual(result.audit, {
    replies: 1,
    toolCalls: 1,
    toolResults: 1,
    userMessages: 0,
    otherItems: 0,
    reasoning: 3,
    encryptedOmitted: 2,
    encryptedWithoutSummary: 1,
    summariesKept: 2,
    mediaKept: 2,
    mediaOmitted: 2,
    textParts: 4,
    textKept: 4,
    shortenedItems: 0,
    shortenedArchives: 0,
    fallbackItems: 0,
  })
  assert.equal(result.body.input[0], input[0])
  assert.ok(result.body.input.includes(recent))
  assert.doesNotMatch(JSON.stringify(result.body), /PRIVATE_ONE|PRIVATE_TWO|PRIVATE_FILE/)
  assert.ok(Object.values(result.audit).every(Number.isSafeInteger))
  const html = trace({ ...request, history: { ...review(6, 4), folded: result.folded, audit: result.audit } })
  assert.doesNotMatch(html, /PRIVATE_|RECENT_ENCRYPTED/)
  assert.match(html, /Of those, without a summary/)
  assert.match(html, /Media omitted/)
})

test('Chat nested calls and linked results stay together and explain a smaller window', () => {
  const messages = [
    {
      role: 'assistant',
      content: 'calling',
      tool_calls: [
        { id: 'x', function: { name: 'a', arguments: 'one' } },
        { id: 'y', function: { name: 'b', arguments: 'two' } },
      ],
    },
    { role: 'tool', tool_call_id: 'x', content: 'one' },
    { role: 'tool', tool_call_id: 'y', content: 'two' },
    ...replies(4),
  ]
  const r = foldExcessModelTurns({ messages }, 5)
  assert.equal(r.providerTurns, 4)
  assert.equal(r.audit.toolCalls, 2)
  assert.equal(r.audit.textKept, 5)
  const html = trace({
    ...request,
    history: { ...review(7, 5), forwarded: 4, folded: r.folded, audit: r.audit },
  })
  assert.match(html, /Some replies include tool calls/)
  assert.match(html, /Linked tool calls/)
  assert.match(html, /<dt>Folded<\/dt><dd>3/)
})

test('compact mode reports truncation without a text retention score', () => {
  const input = [...replies(6).map(item => ({ ...item, content: 'x'.repeat(20000) })), ...replies(4)]
  const { audit, folded } = foldExcessModelTurns({ input }, 4, 70, 'compact')
  assert.equal(audit.shortenedArchives, 1)
  assert.equal(audit.shortenedItems, 6)
  const html = trace({
    ...request,
    history: {
      original: 10,
      forwarded: 4,
      folded,
      keepTurns: 10,
      effectiveKeepTurns: 4,
      reason: 'shorter context',
      audit,
    },
  })
  assert.match(html, /Reduced target on retry/)
  assert.match(html, /Items cut short/)
  assert.doesNotMatch(html, /100%|Text parts kept exactly/)
})

test('request counts survive a restart without storing any audit contents or prompts', t => {
  const { dir, store, route } = setup(t)
  const records = []
  const begin = (db, input, name = 'private-session') =>
    db
      .begin({
        ...route,
        body: { input, session_id: name },
        call: { history: h => records.push(h) },
      })
      .finish(true)
  begin(store, replies(80))
  begin(store, replies(81))
  store.flush()
  assert.doesNotMatch(
    readFileSync(join(dir, 'sessions.json'), 'utf8'),
    /reply-|private-session|audit|textKept/
  )
  const restored = historyStore(dir)
  begin(restored, replies(81))
  begin(restored, replies(7))
  begin(restored, replies(7), '')
  restored.flush()
  assert.deepEqual(
    records.map(r => [r.sessionFolds, r.sessionRequests]),
    [
      [0, 1],
      [1, 2],
      [2, 3],
      [2, 4],
      [null, null],
    ]
  )
  assert.equal(records.at(-2).folded, 0)
})

test('a delayed context correction keeps its own counters and leaves the newer request intact', t => {
  const { store, route } = setup(t)
  route.profile.foldStyle = 'compact'
  const records = []
  const begin = input =>
    store.begin({ ...route, body: { session_id: 'abc', input }, call: { history: h => records.push(h) } })
  const first = begin(replies(70).map(item => ({ ...item, content: 'x'.repeat(4000) })))
  const next = begin(replies(7))
  const corrected = first.correct(Buffer.from(JSON.stringify(first.prepared)))
  assert.ok(corrected)
  const h = records.at(-1)
  assert.deepEqual([h.sessionFolds, h.sessionRequests, h.effectiveKeepTurns], [1, 1, 35])
  const [latest] = store.snapshot([route])
  assert.deepEqual([latest.original, latest.forwarded, latest.folds, latest.requests], [7, 7, 1, 2])
  next.finish(true)
  first.finish(true)
  store.flush()
})
