#!/usr/bin/env node
/**
 * Fetch LiveKit debug/vars for a specific room.
 * Usage: node scratch/lk-stats.js <roomName> <apiKey> <apiSecret>
 * Outputs JSON to stdout.
 */
const http = require('http')
const roomId = process.argv[2] || 'test-dryrun'
const apiKey = process.argv[3] || 'devkey'
const apiSecret = process.argv[4] || 'devkey'

http.get('http://127.0.0.1:7880/debug/vars', function(res) {
  var data = ''
  res.on('data', function(chunk) { data += chunk })
  res.on('end', function() {
    try {
      var parsed = JSON.parse(data)
      var roomKeys = Object.keys(parsed).filter(function(k) {
        return k.indexOf('rooms') >= 0 || k.indexOf('room') >= 0
      })
      for (var i = 0; i < roomKeys.length; i++) {
        var val = parsed[roomKeys[i]]
        if (val && typeof val === 'object' && val.name === roomId) {
          console.log(JSON.stringify({
            participants: val.numParticipants || 'N/A',
            bytesReceived: val.bytesReceived || 0,
            bytesSent: val.bytesSent || 0,
            connections: val.numConnections || 'N/A',
            tracksPublished: val.numTracks || 0
          }))
          return
        }
      }
      console.log(JSON.stringify({ participants: 'room-not-found', bytesReceived: 0, bytesSent: 0, connections: 'N/A', tracksPublished: 0 }))
    } catch (e) {
      console.log(JSON.stringify({ participants: 'parse-error', error: e.message }))
    }
  })
}).on('error', function(e) {
  console.log(JSON.stringify({ participants: 'error', error: e.message }))
})
