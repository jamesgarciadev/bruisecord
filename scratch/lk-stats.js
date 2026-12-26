#!/usr/bin/env node
/**
 * Fetch LiveKit debug/vars for a specific room.
 * Usage: node scratch/lk-stats.js <roomName> <apiKey> <apiSecret>
 * Outputs JSON to stdout.
 *
 * Also works as a room lister if called without args:
 *   node scratch/lk-stats.js --list
 */
const http = require('http')

if (process.argv[2] === '--list') {
  // Dump all room info from debug/vars
  http.get('http://127.0.0.1:7880/debug/vars', function(res) {
    var data = ''
    res.on('data', function(chunk) { data += chunk })
    res.on('end', function() {
      try {
        var parsed = JSON.parse(data)
        var roomKeys = Object.keys(parsed).filter(function(k) {
          return k.indexOf('rooms') >= 0 || k.indexOf('room') >= 0
        })
        console.log(JSON.stringify({ rooms: roomKeys }))
        for (var i = 0; i < roomKeys.length; i++) {
          var val = parsed[roomKeys[i]]
          if (val && typeof val === 'object') {
            console.log(JSON.stringify({ key: roomKeys[i], name: val.name, participants: val.numParticipants, bytesReceived: val.bytesReceived, bytesSent: val.bytesSent }))
          }
        }
      } catch (e) {
        console.log(JSON.stringify({ error: e.message }))
      }
    })
  })
  return
}

var roomId = process.argv[2] || 'test-dryrun'

http.get('http://127.0.0.1:7880/debug/vars', function(res) {
  var data = ''
  res.on('data', function(chunk) { data += chunk })
  res.on('end', function() {
    try {
      var parsed = JSON.parse(data)
      var roomKeys = Object.keys(parsed).filter(function(k) {
        return k.indexOf('rooms') >= 0 || k.indexOf('room') >= 0
      })
      var found = false
      for (var i = 0; i < roomKeys.length; i++) {
        var val = parsed[roomKeys[i]]
        if (val && typeof val === 'object' && (val.name === roomId || val.roomId === roomId)) {
          console.log(JSON.stringify({
            participants: val.numParticipants || 'N/A',
            bytesReceived: val.bytesReceived || 0,
            bytesSent: val.bytesSent || 0,
            connections: val.numConnections || 'N/A',
            tracksPublished: val.numTracks || 0
          }))
          found = true
          break
        }
      }
      if (!found) {
        // Try matching by key suffix
        for (var i = 0; i < roomKeys.length; i++) {
          if (roomKeys[i].indexOf(roomId) >= 0) {
            var val = parsed[roomKeys[i]]
            if (val && typeof val === 'object') {
              console.log(JSON.stringify({
                participants: val.numParticipants || 'N/A',
                bytesReceived: val.bytesReceived || 0,
                bytesSent: val.bytesSent || 0,
                connections: val.numConnections || 'N/A',
                tracksPublished: val.numTracks || 0,
                matchedBy: roomKeys[i]
              }))
              found = true
              break
            }
          }
        }
      }
      if (!found) {
        console.log(JSON.stringify({ participants: 'room-not-found', bytesReceived: 0, bytesSent: 0, connections: 'N/A', tracksPublished: 0 }))
      }
    } catch (e) {
      console.log(JSON.stringify({ participants: 'parse-error', error: e.message }))
    }
  })
}).on('error', function(e) {
  console.log(JSON.stringify({ participants: 'error', error: e.message }))
})
