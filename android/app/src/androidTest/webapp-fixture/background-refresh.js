// Plays the Background refresh document's side of the host protocol in
// RefreshHostRuntimeTest. The row's session, which the host hands over on adoption,
// says what to do next:
// "fixture-refresh-report" asks for a reminder transfer with a stale lease and one with
//   the live lease but no stored schedule, then reports; the code is "ok" only if the
//   host refused both.
// "fixture-refresh-replay" presents the spent token again; "fixture-refresh-reload"
//   reloads the document. Any other session holds the run open until the host ends it.
(function () {
  'use strict'

  var channel = window.silentsuiteRefresh
  var match = /^#t=([A-Za-z0-9_-]{43})$/.exec(location.hash)
  history.replaceState(null, '', location.pathname)
  window.fixtureRefresh = { channel: !!channel, token: !!match }
  if (!channel || !match) return

  var adopted = false
  var waiting = null
  function ask(message, then) {
    waiting = then
    channel.postMessage(JSON.stringify(message))
  }
  channel.addEventListener('message', function (event) {
    if (adopted) {
      var next = waiting
      waiting = null
      if (next) next(JSON.parse(event.data))
      return
    }
    adopted = true
    var reply = JSON.parse(event.data)
    if (!reply.ok) return
    if (reply.session === 'fixture-refresh-replay') {
      channel.postMessage(JSON.stringify({ v: 1, op: 'adopt', token: match[1] }))
      return
    }
    if (reply.session === 'fixture-refresh-reload') return location.reload()
    if (reply.session !== 'fixture-refresh-report') return
    var begin = { v: 1, op: 'beginReminders', type: 'calendar', revision: 'fixture:1', count: 0, limited: false }
    ask(Object.assign({}, begin, { lease: 'A'.repeat(43) }), function (stale) {
      ask(Object.assign({}, begin, { lease: reply.lease }), function (unstored) {
        var types = {}
        ;['calendar', 'contacts', 'tasks'].forEach(function (type) {
          var shown = reply.types.indexOf(type) >= 0
          types[type] = { state: shown ? 'ok' : 'not_eligible', pages: shown ? 1 : 0, omitted: 0 }
        })
        channel.postMessage(JSON.stringify({ v: 1, op: 'report', lease: reply.lease, result: {
          code: !stale.ok && !unstored.ok ? 'ok' : 'failed', wallMs: 5, types: types,
        } }))
      })
    })
  })
  channel.postMessage(JSON.stringify({ v: 1, op: 'adopt', token: match[1] }))
})()
