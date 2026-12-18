/* eslint-disable no-restricted-syntax */
/* eslint-disable max-len */
/* eslint-disable no-bitwise */
/* eslint-disable no-underscore-dangle */ // this has to be here, since other packages use it


/**
 * @file NodeJS Corelink core server
 * @author Robert Pahle, Abhishek Khanna
 * @version V6.0.0.3
 */

const serverVersion = 'v6.0.0.3'
// Validate an explicitly selected research profile before opening server sockets.
const receiverScenarios = require('./receiver/experiment-scenarios')()
const receiverScenarioCatalog = Object.freeze({catalogVersion:1, scenarioSet:receiverScenarios.provenance.mode,
  scenarioSha256:receiverScenarios.provenance.sha256, profiles:receiverScenarios.registry.list()})
const timingDiagnostics = require('./timing-diagnostics')()
timingDiagnostics.event('receiver_scenarios', receiverScenarios.provenance)
const timingNow = () => Number(process.hrtime.bigint()) / 1e6
const trafficMetrics = require('./traffic-metrics')((event, data) => timingDiagnostics.event(event, data))
const trafficMetricsTimer = setInterval(() => trafficMetrics.flush(), 1000)
trafficMetricsTimer.unref()
// v6.0.0.3
// - fix listStreams to allow owner to list
// v6.0.0.2
// - tcp proper split of combined packets
// v6.0.0.1
// - removed all references to room replaced with workspace
// v6.0.0.0
// - data protocol changes
// v5.0.0.0
// - new naming convention implemented
// v4.7.0.0
// - add describeServerFunction and listServerFunctions
// v4.6.0.0
// - enable logging to file and to stream
// v4.5.0.0
// - support ID to allow ordering of control packets
// v4.4.0.0
// - ws data streams encryped
// v4.3.0.0
// - ws control connections encrypted
// v4.2.0.0
// - added signaling of subscribed and dropped streams to senders
// v4.1.0.0
// - added signaling of stale streams
// v4.0.0.1
// - handling of pings for time syncronization
// v4.0.0.0
// - first version that incorporates plugins/apps
// v3.5.1.0
// - added metadata for streams
// v3.5.0.1
// - fixed timeouts for streams
// v3.5.0.0
// - added ws connection option for sender and receiver streams
// v3.4.0.0
// - added tcp connection option for sender and receiver streams
// V3.3.0.0
// - added user announcement for listStream, recevier and update functions
// V3.2.0.0
// - added signaling of MTU (clients need to manage splitting of data)
// V3.1.0.0
// - added signaling of new available streams
// V3.0.0.0
// - new version of protocol

// *** ToDo: check logic for reconnecting streams. could someone reconnect to a
// stream they are not authorized to?
const crypto = require('crypto')
const dgram = require('dgram')
const net = require('net')
const Ws = require('ws').Server
const fs = require('fs')
const https = require('https')
const httpStatic = require('node-static')
const config = require('./config/configure')
const knex = require('./knex/knex.js')
const { createLogger, reportEmergency } = require('./logger');

// should the server output be piped into a corelink stream
// to logging to file copy dockerlog.js.sample to dockerlog.js
const logStream = true
let logFile = true
let logStdOut = true

// Check if the file exists in the current directory, and if it is writable.
fs.access('dockerlog', fs.constants.F_OK, (err) => {
  if (!err) {
    logFile = true
    logStdOut = false
  }
})

const httpsOptions = {
  key: fs.readFileSync(config.key),
  cert: fs.readFileSync(config.cert),
}

// ******** setup default setting
// timeouts for sync server
const controlTimeout = 10 * 60 * 60 * 1000 // (10 hours timeout for the control connection)
const streamTimeout = 30 * 60 * 1000 // (30 minutes stream timeout)
const connectTimeout = 10 * 60 * 1000 // timeout to dump open connections that are not used
const sessionTimeout = 10 * 60 * 60 * 1000 // 10 hours timeout for user token
const testTimeout = 10 * 60 * 1000 // 10 min frequency to test if something timedout

// Ports for sync server
const TCPControl = 20010
const WSControl = 20012
const port = []
// const workspaces = []
// const users = []
// ?? should a token be restricted to a specific IP/Port combination
// users can have several tokens that are in use
// tokens time out separately

const tokens = [] // holds all token related information
// tokens[token] = [] // information for specific token
// tokens[token]['time'] = 342523; // holds the timeout time stamp for the tokens
// tokens[token]['user'] = 1; // holds the user ID for the token
// tokens[token]['streams'] = []; // stream ID of the stream that the token was used for
// tokens[token]['conn'] = %Socket; // control connection for the tcp control channel
// we can expand other token information with
// tokens[token]['other'] = [];

const globalConfig = {}

const functions = [] // holds all objects for functions in use
// all receiver connections via TCP or WS

const connections = []
// connections[IP][port]['conn'] = handle for the connection
// connections[IP][port]['time'] = creation time for stream, used for timeout

// all source and target streams information is stored in source and target
const source = []
const channelLayouts = require('./receiver/channel-layout')(source)
/*
source = [] // holds all source stream information
source[ID] =  [] // stream ID
source[ID]['IP'] = source IP address
source[ID]['port'] = source port
source[ID]['proto'] = ws or tcp or ws
source[ID]['workspace'] = workspace name
source[ID]['type'] = type of stream e.g. 3D, Audio, etc...
source[ID]['alert'] = true/false (alert when new receiver subscribes)
source[ID]['time'] = timeout for stream
source[ID]['meta'] = metadata to send to receivers during negotiation
source[ID]['conn'] = for tcp/ws connections the connection information
 if app works as a user, the from tag is given and therefore derived from another stream
 that from stream can be followed back until we find either the originating user or app
source[ID]['from'] = if derived from other stream
*/

const target = []
/*
target = [] // holds all target stream information
target[ID] =  [] // stream ID
target[ID]['IP'] = source IP address
target[ID]['port'] = source port
target[ID]['proto'] = udp or tcp or ws
target[ID]['workspace'] = workspace name
target[ID]['alert'] = true/false (Alert if stream of specific type becomse available)
target[ID]['echo'] = true/false (send data to receivers with the same username)
target[ID]['type'] = array of type of stream e.g. 3D, Audio, etc...
target[ID]['meta'] = metadata to send to senders during negotiation
target[ID]['time'] = timeout for stream
target[ID]['conn'] = for tcp/ws connections the connection information
*/

// fast structure to access to future connections
const streamRelay = [] // holds all information to relay
// data from source to targets most effectively
/*
streamRelay[IDs] = [] // source stream ID
streamRelay[IDs][IDt] = conn // connection to send data to
*/

// Allowed packet size
const MTU = 20000 // overall size incl. header is not allowed to be larger than this number
//             in the future server could drop packets that are not complying with this

// All server initiated functions
const serverFunctions = []

port.udp = 20011
port.tcp = 20011
port.ws = 20013

// *** ToDo: Remove legacy code once setup was completely changed to database
/*
workspaces.Holodeck = []
workspaces.Holodeck.users = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14']
workspaces.Holodeck.owner = '1'
workspaces.Chalktalk = []
workspaces.Chalktalk.users = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14']
workspaces.Chalktalk.owner = '13'
*/

// initial way to persist changes is loading them from the database
// *** ToDo: Remove legacy code once setup was completely changed to database

// Should there also be groups to manage users better?
// Should there be a web interface to manage users?
// In the future users is partially implemented to come from database,
// but some functions are still using this array, so it is still here
/*
users['1'] = []
users['1'].username = 'Testuser'
users['1'].password = 'Testpassword'
users['2'] = []
users['2'].username = 'Testuser1'
users['2'].password = 'Testpassword'
users['3'] = []
users['3'].username = 'Testuser2'
users['3'].password = 'Testpassword'
users['4'] = []
users['4'].username = 'Testuser3'
users['4'].password = 'Testpassword'
users['5'] = []
users['5'].username = 'Testuser4'
users['5'].password = 'Testpassword'
users['6'] = []
users['6'].username = 'Testuser5'
users['6'].password = 'Testpassword'
users['7'] = []
users['7'].username = 'Testuser6'
users['7'].password = 'Testpassword'
users['8'] = []
users['8'].username = 'Testuser7'
users['8'].password = 'Testpassword'
users['9'] = []
users['9'].username = 'Testuser8'
users['9'].password = 'Testpassword'
users['10'] = []
users['10'].username = 'Testuser9'
users['10'].password = 'Testpassword'
users['11'] = []
users['11'].username = 'Testuser10'
users['11'].password = 'Testpassword'
users['12'] = []
users['12'].username = 'Rob'
users['12'].password = 'Testpassword'
users['13'] = []
users['13'].username = 'Connor'
users['13'].password = 'Testpassword'
users['14'] = []
users['14'].username = 'Zhenyi'
users['14'].password = 'Testpassword'
users['15'] = []
users['15'].username = 'Andrea'
users['15'].password = 'Testpassword'
users['16'] = []
users['16'].username = 'Xavier'
users['16'].password = 'Testpassword'
users['17'] = []
users['17'].username = 'Ben'
users['17'].password = 'Test'
*/

// app can work as a app (e.g. user is the app)
// app can work as a user (e.g. user is the user)

const apps = [] // holds all tokens and related information for apps
// apps[atoken] = [] // information for a specific pre shared app token, always starts with an !
// apps[atoken]['time'] = 0 // holds timeout time stamp for token, 0 for no timeout
// apps[atoken]['name'] = '' // holds app name for the app
// apps[atoken]['streams'] = [] // stream IDs of the stream that the app was used for
// apps[atoken]['conn'] = %Socket // control connection for the tcp control channel
// additional information
// apps[atoken]['other'] = []
/*
apps['!dfshdgs'] = []
apps['!dfshdgs'].time = 0
apps['!dfshdgs'].name = 'Test App'
apps['!dfshdgs'].streams = []
apps['!kljhkl'] = []
apps['!kljhkl'].time = 0
apps['!kljhkl'].name = 'Vive Avatar'
apps['!kljhkl'].streams = []
apps['!gfhdgh'] = []
apps['!gfhdgh'].time = 0
apps['!gfhdgh'].name = 'Hanging out on the Holodeck'
apps['!gfhdgh'].streams = []
*/

// setting root ca certificate for self signed server certificates
if (typeof config.ca !== 'undefined') {
  httpsOptions.ca = fs.readFileSync(config.ca)
}

//* ****************  Utility functions */
/**
 * generates random string of characters i.e salt
 * @function
 * @param {number} length - Length of the random string.
 */

function genRandomString(length) {
  return crypto.randomBytes(Math.ceil(length / 2))
    .toString('hex') // convert to hexadecimal format
    .slice(0, length) // return required number of characters
}

/*
* hash password with sha512.
* @function
* @param {string} password - List of required fields.
* @param {string} salt - Data to be validated.
*/
function hashSha512(password, salt) {
  const hash = crypto.createHmac('sha512', salt) /** Hashing algorithm sha512 */
  hash.update(password)
  const value = hash.digest('hex')
  return {
    salt,
    passwordHash: value,
  }
}


function saltHashPassword(userPassword) {
  const salt = genRandomString(16) // Gives us salt of length 16
  const passwordData = hashSha512(userPassword, salt)
  return { password: passwordData.passwordHash, salt }
}


//* **************** Server */
async function run() {
  // catch exceptions
  process.on('uncaughtException', (err) => {
    reportEmergency(err, 'uncaught exception; server stopping');
    process.exit(1)
  })

  process.on('unhandledRejection', (reason) => {
    reportEmergency(reason, 'unhandled rejection; server stopping')
    process.exit(1)
  })

  function relayLogs(...args) {
    if (logStream) {
      const data = Buffer.from(`${Date.now()} ${args[0]}`)
      // The relay framing carries the payload length in a uint16, so it
      // cannot represent more than 65535 bytes. Anything bigger (e.g. a
      // very large streamRelay dump once many clients are connected)
      // would make writeUInt16LE throw RangeError, which previously
      // bubbled up through log.info() and aborted receiver.process(),
      // leaving the client with an empty response (MTU=0). Truncate
      // safely instead so log relay is best-effort and never breaks the
      // request handler.
      const MAX_RELAY_PAYLOAD = 0xFFFF
      const payload = data.length > MAX_RELAY_PAYLOAD
        ? data.slice(0, MAX_RELAY_PAYLOAD)
        : data
      const header = Buffer.alloc(8)

      header.writeUInt16LE(0, 0)
      header.writeUInt16LE(payload.length, 2)
      header.writeUInt32LE(0, 4)

      const packet = [header, payload]
      const message = Buffer.concat(packet)
      // eslint-disable-next-line no-use-before-define
      relayData(message)
    }
  }

  // Instantiate the logger.
  const log = createLogger({ serverVersion, logFile, logStdOut, customFn: relayLogs });
  const loggerStatusTimer = setInterval(() => timingDiagnostics.event('logger_status', log.getStatus()), 1000)
  loggerStatusTimer.unref()

  // pre-setting arrays with data while we convert the server to use only the database
  let content = await knex('workspaces')
    .select({
      workspace: 'workspace_name',
      userId: 'group_user.user_id',
      ownerId: 'workspaces.owner_id',
    })
    .leftJoin('group_workspace', 'workspace_id', '=', 'workspaces.id')
    .leftJoin('group_user', 'group_workspace.group_id', '=', 'group_user.group_id')
    .catch((err) => log.error(err, 'error occurred while querying content'))

  const workspaces = []
  for (const key in content) {
    if (key) {
      if (typeof workspaces[content[key].workspace] === 'undefined') {
        workspaces[content[key].workspace] = []
      }
      if (typeof workspaces[content[key].workspace].users === 'undefined') {
        workspaces[content[key].workspace].users = []
      }
      if (content[key].userId !== null) {
        workspaces[content[key].workspace].users.push(content[key].userId.toString())
      }
      workspaces[content[key].workspace].owner = content[key].ownerId.toString()
    }
  }

  const users = []
  content = await knex('users')
    .select({
      userId: 'id',
      username: 'username',
    })
    .orderBy('id')
    .catch((err) => log.error(err, 'error occurred while querying users'))

  for (const key in content) {
    if (key) {
      const { userId, username } = content[key]
      users[userId] = []
      users[userId].username = username
    }
  }

  content = await knex('apps')
    .select({
      app: 'app_name',
      token: 'token',
      time: 'time',
    })
    .orderBy('id')
    .catch((err) => log.error(err, 'error occurred while querying apps'))

  for (const key in content) {
    if (key) {
      const { app } = content[key]
      const { token } = content[key]
      let { time } = content[key]

      if (time == null) time = 0
      apps[token] = []
      apps[token].time = time
      apps[token].name = app
      apps[token].streams = []
    }
  }

  // making sure that the apps cannot be overwritten
  if (logStream) {
    source[0] = []
    source[0].IP = ''
    source[0].port = 0
    source[0].proto = 'local'
    source[0].workspace = 'Log'
    source[0].type = 'LogStream'
    source[0].alert = false
    source[0].time = Date.now()
    source[0].from = 'LogStream'

    apps['!log'].streams.push(0)
    apps['!log'].conn = []

    streamRelay[0] = []
  }


  // start application
  globalConfig.debug = process.env.CORELINK_PACKET_DEBUG === '1'

  const stdin = process.openStdin()
  if (stdin.isTTY) stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')

  function listStreams() {
    let token
    let user
    let s
    let key
    let sr
    let t
    let tsr
    let IP
    let connectionPort

    log.info('listing streams')
    for (token in tokens) {
      if (token !== '') {
        log.info(`token: ${token}, user: ${users[tokens[token].user].username}, streams: ${tokens[token].streams.toString()}, time: ${tokens[token].time}`);
      }
    }
    for (token in apps) {
      if (token) {
        log.info(`token: ${token}, app: ${apps[token].name}, streams: ${apps[token].streams.toString()}, time: ${apps[token].time}`)
      }
    }

    for (s in source) {
      if (s) {
        for (token in tokens) {
          if (token) {
            for (key in tokens[token].streams) {
              if (tokens[token].streams[key] === s) {
                user = users[tokens[token].user].username
                break
              }
            }
          }
        }
        log.info(`source: ${s}, User: ${user}, IP: ${source[s].IP}:${source[s].port}, proto: ${source[s].proto}, workspace: ${source[s].workspace}, alert: ${source[s].alert}, type: ${source[s].type}, time: ${source[s].time}, from: ${source[s].from}`)
      }
    }

    for (t in target) {
      if (t) {
        log.info(`target: ${t}, IP: ${target[t].IP}:${target[t].port}, proto: ${target[t].proto}, workspace: ${target[t].workspace}, alert: ${target[t].alert}, type: ${target[t].type}, time: ${target[t].time}`)
      }
    }
    for (sr in streamRelay) {
      if (sr) {
        for (tsr in streamRelay[sr]) if (tsr) log.info(`relaying ${sr} -> ${tsr}`)
      }
    }
    log.info({ streamRelay }, 'streamRelay')

    for (IP in connections) {
      if (IP) {
        for (connectionPort in connections[IP]) {
          if (connectionPort) {
            log.info(`connection stored for ${IP}:${connectionPort}`)
          }
        }
      }
    }
  }

  stdin.on('data', (key) => {
  // console.log(key.charCodeAt(0));
  // console.log(key.charCodeAt(1));
  // console.log(key.charCodeAt(2));
  // console.log(key.charCodeAt(3));
    if (key === '\u0003') process.exit()


    if (key.charCodeAt(0) === 115) listStreams()

    if ((key.charCodeAt(0) === 27) && (key.charCodeAt(1) === 91)) {
      if ((key.charCodeAt(2) === 65)) {
        log.info('debug on')
        globalConfig.debug = true
      }
      if ((key.charCodeAt(2) === 66)) {
        log.info('debug off')
        globalConfig.debug = false
      }
    }
  })

  function findApps(streamID) {
    let user = ''
    // eslint-disable-next-line no-shadow
    let apps
    let userApps
    let token
    if (globalConfig.debug) log.debug(`findApps: ${streamID}`)
    user = ''
    apps = []
    if ((typeof source[streamID] !== 'undefined') && (source[streamID].from !== '')) {
      userApps = findApps(source[streamID].from)
      if (userApps.user !== '') user = userApps.user
      if (userApps.apps.length > 0) apps = userApps.apps
    } else {
      for (token in tokens) {
        if (tokens[token].streams.includes(streamID)) {
          user = users[tokens[token].user].username
          break
        }
      }
    }
    for (token in apps) {
      if (apps[token].streams.includes(streamID)) {
        apps.push(apps[token].name)
        break
      }
    }
    return { user, apps }
  }

  // Garbage-collect every stream owned by the user/app whose control
  // connection (TCP or WebSocket) is closing. Without this the custom
  // NetMusic3D server keeps zombie senders/receivers in memory forever
  // and they pollute every subsequent listStreams call for every other
  // client. Safe to call repeatedly: the inner loops just no-op once
  // the owner has already been emptied.
  function cleanupStreamsForConn(conn, label) {
    try {
      // tokens[token].streams[] is polluted: it contains BOTH streams the
      // client created (sender) AND streams it subscribed to (receiver).
      // We must not delete other clients' senders just because this client
      // subscribed to them. Iterate source/target directly and only remove
      // entries whose own .conn matches the closing connection.
      const removedOwnedSources = []
      const removedOwnedTargets = []

      for (const streamID in source) {
        const s = source[streamID]
        if (!s || s.controlConn !== conn) continue
        try {
          if (typeof s.IP !== 'undefined' && typeof s.port !== 'undefined'
              && typeof connections[s.IP] !== 'undefined'
              && typeof connections[s.IP][s.port] !== 'undefined') {
            delete connections[s.IP][s.port]
            if (Object.keys(connections[s.IP]).length === 0) delete connections[s.IP]
          }
          try { serverFunctions.stale.process(streamID) } catch (e) { log.warn(`stale.process failed for ${streamID}: ${e && e.message}`) }
          try { delete streamRelay[streamID] } catch (e) { /* ignore */ }
          delete source[streamID]
          channelLayouts.remove(streamID)
          removedOwnedSources.push(streamID)
        } catch (innerErr) {
          log.error(innerErr, `cleanup source ${streamID} failed`)
        }
      }

      for (const streamID in target) {
        const t = target[streamID]
        if (!t || t.controlConn !== conn) continue
        try {
          for (const relayStream in streamRelay) {
            const relayMap = streamRelay[relayStream]
            if (relayMap && typeof relayMap === 'object' && (streamID in relayMap)) {
              try { serverFunctions.dropped.process(relayStream, streamID) } catch (e) { log.warn(`dropped.process failed: ${e && e.message}`) }
              try { delete relayMap[streamID] } catch (e) { /* ignore */ }
            }
          }
          if (typeof t.IP !== 'undefined' && typeof t.port !== 'undefined'
              && typeof connections[t.IP] !== 'undefined'
              && typeof connections[t.IP][t.port] !== 'undefined') {
            delete connections[t.IP][t.port]
            if (Object.keys(connections[t.IP]).length === 0) delete connections[t.IP]
          }
          delete target[streamID]
          removedOwnedTargets.push(streamID)
        } catch (innerErr) {
          log.error(innerErr, `cleanup target ${streamID} failed`)
        }
      }

      // Detach token/app from this closed connection and purge their stream
      // lists of any IDs that no longer exist in source/target.
      const purgeOwner = (ownerEntry) => {
        if (!ownerEntry || !Array.isArray(ownerEntry.streams)) return
        ownerEntry.streams = ownerEntry.streams.filter(
          (sid) => (typeof source[sid] !== 'undefined') || (typeof target[sid] !== 'undefined')
        )
      }
      for (const tokenKey in tokens) {
        if (tokens[tokenKey] && tokens[tokenKey].conn === conn) {
          tokens[tokenKey].conn = undefined
        }
        purgeOwner(tokens[tokenKey])
      }
      for (const appKey in apps) {
        if (apps[appKey] && apps[appKey].conn === conn) {
          apps[appKey].conn = undefined
        }
        purgeOwner(apps[appKey])
      }

      if (removedOwnedSources.length || removedOwnedTargets.length) {
        log.info(`cleaning up streams (${label}): owned sources=${JSON.stringify(removedOwnedSources)} owned targets=${JSON.stringify(removedOwnedTargets)}`)
      } else {
        log.info(`cleaning up streams (${label}): nothing owned by this conn`)
      }
    } catch (outerErr) {
      log.error(outerErr, `cleanupStreamsForConn (${label}) crashed`)
    }
  }

  // holds all error messages
  const errorList = []
  errorList[1] = 'Key Functionname not set'
  errorList[2] = 'Function does not exist.'
  errorList[3] = 'Required key not supplied'
  errorList[4] = 'Access denied.'
  errorList[5] = 'Workspace does already exist.'
  errorList[6] = 'Workspace does not exist.'
  errorList[7] = 'Wrong StreamID.'
  errorList[8] = 'Invalid app token, access denied.'
  errorList[9] = 'Database error'
  errorList[10] = 'Cannot update default workspace.'
  errorList[11] = 'User already found in database'
  errorList[12] = 'Group doesnt exist in the database'
  errorList[13] = 'Current user doesnt have right to add user to the group'
  errorList[14] = 'User does not exist in Database'
  errorList[15] = 'Password not provided'
  errorList[16] = 'Current user is not admin'
  errorList[17] = 'User is already authenticated on this server'

  function getErrorMessage(code) {
    const response = {}
    response.statusCode = code
    response.message = errorList[code]
    return (response)
  }

  async function checkAuth(message) {
    if ('token' in message) {
      // check if token is valid for a user
      const token = await knex('tokens')
        .first({ userId: 'user_id', time: 'time' })
        .where('token', message.token)
        .catch((error) => {
          log.warn({ error: error && error.message }, 'Authentication database lookup failed')
          throw error
        })

      if ((typeof token !== 'undefined') && ((Date.now() - controlTimeout) < token.time)) return token.userId

      // check if token is valid for an app
      const app = (await knex('apps')
        .first('time')
        .where('token', message.token)
        .catch((error) => {
          log.warn(`[TRACE] checkAuth knex(apps) error: ${error && error.message}`)
          throw error
        }))
      if (typeof app !== 'undefined') return message.token

      return getErrorMessage(4)
    }
    return getErrorMessage(3)
  }

  // var functions = [] holds all objects for functions in use

  functions.auth = {
    info: {
      name: 'auth',
      description: 'authenticate a user',
      version: '1.0.1.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'auth',
        },
        username: {
          description: 'User name to authenticate',
          type: 'string',
          sample: 'Testuser',
        },
        password: {
          description: 'Password for this user',
          type: 'string',
          sample: 'Testpassword',
        },
        token: {
          description: 'If no username or password are given an app can authenticate with this token otherwise it can be omitted or left empty',
          type: 'string',
          default: '',
        },
      },
      responses: {
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
        IP: {
          description: 'source IP of the client',
          type: 'string',
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    process: async (message, IP, conn) => {
      let response = {}
      response.statusCode = 0
      if (('username' in message) && ('password' in message)) {
        // check password and username
        // *** ToDo: authenticate via LDAP / oAuth
        // saving function in case of rollback
        // for (var key in users) if ((users[key]['username'] === message['username'])
        //  && (users[key]['password'] === message['password'])) authenticated = key
        const user = await knex('users')
          .first({
            userId: 'id',
            password: 'password',
            salt: 'salt',
          })
          .where('username', message.username)
          .catch((error) => {
            throw error
          })
        if ((typeof user !== 'undefined') && (hashSha512(message.password, user.salt).passwordHash === user.password)) {
          // Reject if this user is already authenticated with a live
          // (open) WebSocket connection. Prevents two clients with the
          // same username from coexisting on the server.
          for (const existingToken in tokens) {
            const entry = tokens[existingToken]
            if (entry && entry.user === user.userId
                && entry.conn
                && typeof entry.conn.readyState !== 'undefined'
                && entry.conn.readyState === 1) {
              return getErrorMessage(17)
            }
          }
          response.token = crypto.createHash('sha256')
            .update(message.username + message.password + (new Date().getTime()))
            .digest('hex')
          await knex('tokens')
            .insert({
              user_id: user.userId,
              token: response.token,
              time: Date.now(),
              IP,
              //              port: conn._socket._peername.port,
            })
            .catch((error) => {
              throw error
            })

          response.IP = IP

          // *** ToDo: remove legacy token array
          tokens[response.token] = []
          tokens[response.token].time = Date.now() // timeout data
          tokens[response.token].user = user.userId // holds the user id for the token
          tokens[response.token].streams = [] // provision for streams that get added
          tokens[response.token].conn = conn
          return (response)
        }
        return (getErrorMessage(4))
      }
      if ('token' in message) {
        const app = await knex('apps')
          .first({ appId: 'id' })
          .where('token', message.token)
          .catch((error) => {
            throw error
          })
        // *** ToDo: App can only be run once, since it has only one token...
        if ((typeof app !== 'undefined')) {
          await knex('apps')
            .where({ id: app.appId })
            .update({
              time: Date.now(),
              IP,
              updated_at: knex.fn.now(),
            })
            .catch((error) => {
              throw error
            })
          response.token = message.token
          response.IP = IP

          // *** ToDo: remove legacy apps array
          apps[message.token].time = Date.now() // timeout data
          apps[message.token].conn = conn
        } else return (getErrorMessage(8))
      } else {
        response = getErrorMessage(3)
        response.message += ' (username, password or token missing)'
        return (response)
      }
      return (response)
    },
  }

  functions.keepAlive = {
    info: {
      name: 'keepAlive',
      description: 'ping the server to keep alive',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'keepAlive',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      log.debug('*** keep alive ***')
      const response = {}
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      response.statusCode = 0
      if (typeof data !== 'object') {
        log.info(response, 'response')
        return (response)
      }
      return (data)
    },
  }

  functions.listFunctions = {
    info: {
      name: 'listFunctions',
      description: 'list available client functions',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'listFunctions',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        functionList: {
          description: 'list of functions',
          type: 'string',
          sample: Object.keys(functions),
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const response = {}
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      response.statusCode = 0
      if (typeof data !== 'object') {
        response.functionList = Object.keys(functions)
        log.info(response, 'response')
        return (response)
      }
      return (data)
    },
  }

  functions.listServerFunctions = {
    info: {
      name: 'listServerFunctions',
      description: 'list available server functions',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'listServerFunctions',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        functionList: {
          description: 'list of server functions',
          type: 'string',
          sample: Object.keys(serverFunctions),
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const response = {}
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      response.statusCode = 0
      if (typeof data !== 'object') {
        response.functionList = Object.keys(serverFunctions)
        log.info(response, 'response')
        return (response)
      }
      return (data)
    },
  }

  functions.describeFunction = {
    info: {
      name: 'describeFunction',
      description: 'retrieve client initiated function description',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'describeFunction',
        },
        functionName: {
          description: 'function to get info about',
          type: 'string',
          sample: 'listFunctions',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        description: {
          description: 'information about the function',
          type: 'object',
          sample: functions.listFunctions.info,
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      let response = {}
      if (typeof data !== 'object') {
        if ('functionName' in message) {
          if (functions[message.functionName] === undefined) response = getErrorMessage(2)
          else {
            response.description = functions[message.functionName].info
            response.statusCode = 0
          }
        } else response = getErrorMessage(1)
        return (response)
      }
      return (data)
    },
  }

  functions.describeServerFunction = {
    info: {
      name: 'describeServerFunction',
      description: 'retrieve description of server initiated function',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'describeServerFunction',
        },
        functionName: {
          description: 'server function to get info about',
          type: 'string',
          sample: 'update',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        description: {
          description: 'information about the function',
          type: 'object',
          sample: functions.listFunctions.info,
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      let response = {}
      if (typeof data !== 'object') {
        if ('functionName' in message) {
          if (serverFunctions[message.functionName] === undefined) response = getErrorMessage(2)
          else {
            response.description = serverFunctions[message.functionName].info
            response.statusCode = 0
          }
        } else response = getErrorMessage(1)
        return (response)
      }
      return (data)
    },
  }

  functions.listWorkspaces = {
    info: {
      name: 'listWorkspaces',
      description: 'list existing workspaces',
      version: '1.0.1.0',
      author: 'Robert Pahle , Abhishek Khanna',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'listWorkspaces',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        workspaceList: {
          description: 'array of available workspaces',
          type: 'array',
          sample: [],
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      // *** ToDo: list only workspaces that user has access to.
      if (typeof data !== 'object') {
        const workspacesName = await knex('workspaces')
          .select({
            workspace: 'workspace_name',
          })
          .catch((error) => {
            throw error
          })
        const result = []
        for (const workspace in workspacesName) {
          if (workspace) result.push(workspacesName[workspace].workspace)
        }
        response.workspaceList = result
        response.statusCode = 0
        return (response)
      }
      return (data)
    },
  }

  functions.addWorkspace = {
    info: {
      name: 'addWorkspace',
      description: 'add a new workspace',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'addWorkspace',
        },
        workspace: {
          description: 'name of the workspace',
          type: 'string',
          sample: 'newworkspace',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data === 'number') {
        if ('workspace' in message) {
          // *** ToDo: remove legacy workspaces array
          if (typeof workspaces[message.workspace] === 'undefined') {
            workspaces[message.workspace] = []
            workspaces[message.workspace].owner = data
            workspaces[message.workspace].users = [data]
          }

          // *** ToDo: need to sanitize workspace name befor inserting to database
          const workspace = await knex('workspaces')
            .first({ workspaceId: 'id' })
            .where('workspace_name', message.workspace)
            .catch((error) => {
              throw error
            })
          if (typeof workspace === 'undefined') {
            await knex('workspaces').insert({ owner_id: data, workspace_name: message.workspace })
              .catch((error) => {
                throw error
              })
            response.statusCode = 0
            return (response)
          }
          return getErrorMessage(5)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.setDefaultWorkspace = {
    info: {
      name: 'setDefaultWorkspace',
      description: 'set a default workspace',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'setDefaultWorkspace',
        },
        workspace: {
          description: 'name of the workspace',
          type: 'string',
          sample: 'newworkspace',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data === 'number') {
        if ('workspace' in message) {
          // *** ToDo: make sure we cannot set default workspace that user has no access to */
          const workspace = await knex('workspaces')
            .first({ workspaceId: 'id' })
            .where('workspace_name', message.workspace)
            .catch((error) => {
              throw error
              // *** ToDo: throw correct error message
              // return getErrorMessage(10)
            })
          if (typeof workspace === 'undefined') {
            return getErrorMessage(10)
          }
          await knex('users')
            .where({ id: data })
            .update({
              workspace_id: workspace.workspaceId,
            })
            .catch((error) => {
              throw error
            })
          response.statusCode = 0
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.getDefaultWorkspace = {
    info: {
      name: 'getDefaultWorkspace',
      description: 'get a default workspace',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'getDefaultWorkspace',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        workspace: {
          description: 'the default workspace or empty if no default workspace is set',
          type: 'string',
          sample: 'newworkspace',
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data === 'number') {
        const workspace = await knex('users')
          .select({ workspace: 'workspace_name' })
          .where('users.id', '=', data)
          .leftJoin('workspaces', 'workspace_id', '=', 'workspaces.id')
          .catch((err) => log.error(err, 'error occurred while querying users'))

        if (typeof workspace !== 'undefined') {
          response.workspace = workspace[0].workspace
        } else response.workspace = ''

        response.statusCode = 0
        return (response)
      }
      return (data)
    },
  }

  functions.rmWorkspace = {
    info: {
      name: 'rmWorkspace',
      description: 'remove an existing workspace',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'rmWorkspace',
        },
        workspace: {
          description: 'name of the workspace',
          type: 'string',
          sample: 'newworkspace',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        if ('workspace' in message) {
          const workspace = await knex('workspaces')
            .where('workspace_name', message.workspace)
            .del()
            .catch((error) => {
              throw error
            })
          if (globalConfig.debug && workspace) log.info(`${message.workspace} was deleted successfully`)
          if (typeof workspaces[message.workspace] !== 'undefined') {
            // *** ToDo: make sure that existing connections to this workspace will be terminated
            // *** ToDo: remove legacy workspaces array
            delete workspaces[message.workspace]

            response.statusCode = 0
            return (response)
          }
          return getErrorMessage(6)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.addUser = {
    info: {
      name: 'addUser',
      description: 'add a new User',
      version: '1.0.0.2',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'addUser',
        },
        username: {
          description: 'name of the user',
          type: 'string',
          sample: 'newuser',
        },
        password: {
          description: 'password of the user',
          type: 'string',
          sample: 'password',
        },
        admin: {
          description: 'user is an admin',
          type: 'boolean',
          default: false,
        },
        first: {
          description: 'first name of the user',
          type: 'string',
          sample: 'firstname',
        },
        last: {
          description: 'last name of the user',
          type: 'string',
          sample: 'lastname',
        },
        email: {
          description: 'email of the user',
          type: 'string',
          sample: 'test@gmail.com',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        const workMessage = message
        if ('username' in message && 'password' in message && 'email' in message && 'first' in message && 'last' in message) {
          const oldUser = await knex('users')
            .first({ userId: 'id' })
            .where('username', workMessage.username)
            .catch((error) => {
              throw error
            })
          if (typeof oldUser === 'undefined') {
            log.info('no old user found')
            const password = saltHashPassword(workMessage.password)
            if (typeof message.admin === 'undefined') workMessage.admin = false
            await knex('users').insert({
              username: workMessage.username,
              password: password.password,
              salt: password.salt,
              email: workMessage.email,
              first: workMessage.first,
              last: workMessage.last,
              admin: workMessage.admin,
            })
              .catch((error) => {
                throw error
              })
            response.statusCode = 0
            return (response)
          }
          return getErrorMessage(11)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.password = {
    info: {
      name: 'password',
      description: 'change password for an existing User',
      version: '1.0.0.2',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'password',
        },
        password: {
          description: 'new password of the User',
          type: 'string',
          sample: 'Testpassword',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        if ('password' in message) {
          const newPassword = saltHashPassword(message.password)
          const command = await knex('users')
            .where('id', tokens[message.token].user)
            .update({ password: newPassword.password, salt: newPassword.salt })
            .catch((error) => {
              throw error
            })
          if (globalConfig.debug && command) log.info(`${tokens[message.token].user} password updated`)

          response.statusCode = 0
          return (response)
        }
        return getErrorMessage(15)
      }
      return (data)
    },
  }

  functions.rmUser = {
    info: {
      name: 'rmUser',
      description: 'remove an existing User',
      version: '1.0.0.2',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'rmUser',
        },
        username: {
          description: 'name of the User',
          type: 'string',
          sample: 'newuser',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        if ('username' in message) {
          log.info(`removing user: ${message.username}`)
          const command = await knex('users')
            .where('username', message.username)
            .del()
            .catch((error) => {
              throw error
            })
          if (globalConfig.debug && command) log.info(`${message.username} was deleted successfully`)

          response.statusCode = 0
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.getUser = {
    info: {
      name: 'getUser',
      description: 'get user with username',
      version: '1.0.0.1',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'getUser',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
        username: {
          description: 'username of the selected User',
          type: 'string',
          sample: 'Testuser',
        },
      },
      responses: {
        user: {
          description: 'data of the user',
          type: 'array',
          sample: [],
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        if ('username' in message) {
          log.info(`get user: ${message.username}`)
          const command = await knex('users')
            .first(['username', 'email', 'first', 'last', 'admin'])
            .where('username', message.username)
            .catch((error) => {
              throw error
            })
          if (globalConfig.debug && command) log.info(`${message.username} data was fetched from DB`)

          response.user = command
          response.statusCode = 0
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }
  functions.setUser = {
    info: {
      name: 'setUser',
      description: 'get user with username',
      version: '1.0.0.1',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'setUser',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
        oldUsername: {
          description: 'name of the user',
          type: 'string',
          sample: 'newuser',
        },
        username: {
          description: 'name of the user',
          type: 'string',
          sample: 'newuser',
        },
        password: {
          description: 'password of the user',
          type: 'string',
          sample: 'password',
        },
        admin: {
          description: 'user is an admin',
          type: 'boolean',
          default: false,
        },
        first: {
          description: 'first name of the user',
          type: 'string',
          sample: 'firstname',
        },
        last: {
          description: 'last name of the user',
          type: 'string',
          sample: 'lastname',
        },
        email: {
          description: 'email of the user',
          type: 'string',
          sample: 'test@gmail.com',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        const workMessage = message
        if ('oldUsername' in message && 'username' in message && 'email' in message && 'first' in message && 'last' in message) {
          const command = await knex('users')
            .where('username', workMessage.oldUsername)
            .update({
              username: workMessage.username,
              email: workMessage.email,
              first: workMessage.first,
              last: workMessage.last,
            })
            .catch((error) => {
              throw error
            })

          if (globalConfig.debug && command) log.info(`${message.username} was updated successfully`)
          response.statusCode = 0
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.listUsers = {
    info: {
      name: 'listUsers',
      description: 'list existing users',
      version: '1.0.0.1',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'listUsers',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        userList: {
          description: 'array of available users',
          type: 'array',
          sample: [],
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        const userList = await knex('users')
          .select(['username', 'email', 'first', 'admin'])
          .catch((error) => {
            throw error
          })
        response.userList = userList
        response.statusCode = 0
        return (response)
      }
      return (data)
    },
  }

  // group functions  :

  functions.addGroup = {
    info: {
      name: 'addGroup ',
      description: 'add a new Group',
      version: '1.0.0.2',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'addGroup',
        },
        group: {
          description: 'name of the new Group',
          type: 'string',
          sample: 'group',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        if ('group' in message) {
          const oldGroup = await knex('groups')
            .first({ groupId: 'id' })
            .where('group_name', message.group)
            .catch((error) => {
              throw error
            })
          if (typeof oldGroup === 'undefined') {
            log.info('no old user found')
            await knex('groups').insert({
              owner_id: tokens[message.token].user, group_name: message.group,
            })
              .catch((error) => {
                throw error
              })
            response.statusCode = 0
            return (response)
          }
          return getErrorMessage(5)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.addUserGroup = {
    info: {
      name: 'addUserGroup ',
      description: 'add a user to a Group',
      version: '1.0.0.1',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'addUserGroup',
        },
        group: {
          description: 'name of the  Group',
          type: 'string',
          sample: 'group',
        },
        user: {
          description: 'name user attached to the Group',
          type: 'string',
          sample: 'admin',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      // ToDo: what happens when the message is an app?
      if (typeof data !== 'object') {
        if ('group' in message) {
          const oldGroup = await knex('groups')
            .first({ groupId: 'id', ownerId: 'owner_id' })
            .where('group_name', message.group)
            .catch((error) => {
              throw error
            })

          if (typeof oldGroup !== 'undefined') {
            log.info('group found')
            const oldUser = await knex('users')
              .first({ userId: 'id' })
              .where('username', message.user)
              .catch((error) => {
                throw error
              })
            if (typeof oldUser !== 'undefined') {
              const admin = await knex('users')
                .first('admin')
                .where('id', tokens[message.token].user)
                .catch((error) => {
                  throw error
                })
              if ((oldGroup.ownerId === tokens[message.token].user) || (admin.admin === 1)) {
                log.info('login user is either the admin or owner')

                await knex('group_user').insert({
                  owner_id: tokens[message.token].user, group_id: oldGroup.groupId, user_id: oldUser.userId,
                })
                  .catch((error) => {
                    throw error
                  })
                response.statusCode = 0
                return (response)
              }
              return getErrorMessage(13)
            }
            return getErrorMessage(14)
          }
          return getErrorMessage(12)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.rmUserGroup = {
    info: {
      name: 'rmUserGroup ',
      description: 'remove a user to a Group',
      version: '1.0.0.1',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'rmUserGroup',
        },
        group: {
          description: 'name of the Group',
          type: 'string',
          sample: 'group',
        },
        user: {
          description: ' user that need to remove from that Group',
          type: 'string',
          sample: 'admin',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        if ('group' in message) {
          const oldGroup = await knex('groups')
            .first({ groupId: 'id', ownerId: 'owner_id' })
            .where('group_name', message.group)
            .catch((error) => {
              throw error
            })

          if (typeof oldGroup !== 'undefined') {
            log.info('group found')
            const oldUser = await knex('users')
              .first({ userId: 'id' })
              .where('username', message.user)
              .catch((error) => {
                throw error
              })
            if (typeof oldUser !== 'undefined') {
              const admin = await knex('users')
                .first('admin')
                .where('id', tokens[message.token].user)
                .catch((error) => {
                  throw error
                })
              if (globalConfig.debug) {
                log.info(admin, 'owner details')
              }
              if ((oldGroup.ownerId === tokens[message.token].user) || (admin.admin === 1)) {
                if (globalConfig.debug) log.info('login user is either the admin or owner')
                const command = await knex('group_user')
                  .where('user_id', oldUser.userId).where('group_id', oldGroup.groupId)
                  .del()
                  .catch((error) => {
                    throw error
                  })
                if (globalConfig.debug && command) log.info(`${oldUser.username} removed from the group ${oldGroup.groupId}`)
                response.statusCode = 0
                return (response)
              }
              return getErrorMessage(13)
            }
            return getErrorMessage(14)
          }
          return getErrorMessage(12)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.changeOwner = {
    info: {
      name: 'changeOwner',
      description: 'change an existing Group ownership',
      version: '1.0.0.1',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'changeOwner',
        },
        group: {
          description: 'name of the Group',
          type: 'string',
          sample: 'group',
        },
        username: {
          description: 'name of the new owner',
          type: 'string',
          sample: 'Testuser',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        if ('group' in message) {
          const admin = await knex('users')
            .first('admin')
            .where('id', tokens[message.token].user)
            .catch((error) => {
              throw error
            })
          if (admin.admin === 1) {
            const owner = await knex('users')
              .first({ userId: 'id' })
              .where('username', message.username)
              .catch((error) => {
                throw error
              })
            const command = await knex('groups')
              .where('group_name', message.group)
              .update('owner_id', owner.userId)
              .catch((error) => {
                throw error
              })
            if (globalConfig.debug && command) log.info(`${owner.username} was made the group owner`)
            response.statusCode = 0
            return (response)
          }
          return getErrorMessage(16)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }


  functions.rmGroup = {
    info: {
      name: 'rmGroup',
      description: 'remove an existing Group',
      version: '1.0.0.1',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'rmGroup',
        },
        group: {
          description: 'name of the Group',
          type: 'string',
          sample: 'group',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        if ('group' in message) {
          const command = await knex('groups')
            .where('group_name', message.group)
            .del()
            .catch((error) => {
              throw error
            })
          if (globalConfig.debug && command) log.info(`${message.group} was removed`)

          response.statusCode = 0
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.listGroups = {
    info: {
      name: 'listGroups',
      description: 'list existing Group',
      version: '1.0.0.2',
      author: 'Abhishek Khanna',
      email: 'ak7907@nyu.edu',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'listGroups',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        listGroup: {
          description: 'array of available Group',
          type: 'array',
          sample: [],
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      const response = {}
      if (typeof data !== 'object') {
        const groupList = await knex('groups')
          .select({ groupName: 'group_name' })
          .catch((error) => {
            throw error
          })
        const result = []
        for (const grp in groupList) {
          if (grp) result.push(groupList[grp].groupName)
        }
        response.groupList = result
        response.statusCode = 0
        return (response)
      }
      return (data)
    },
  }


  functions.sender = {
    info: {
      name: 'sender',
      description: 'register a new stream as sender',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'sender',
        },
        workspace: {
          description: 'name of the workspace',
          type: 'string',
          sample: 'Holodeck',
        },
        senderID: {
          description: 'if one wishes to update a stream, set the existing streamID',
          type: 'string',
          default: '',
        },
        from: {
          description: 'apps can set a corresponding stream this data came from',
          type: 'string',
          default: '',
        },
        proto: {
          description: 'Protocol for the stream to use (udp/tcp/ws)',
          type: 'string',
          sample: 'udp',
        },
        IP: {
          description: 'IP address from which the connection will be made (this is usually the IP one gets from the auth function)',
          type: 'string',
        },
        port: {
          description: 'Port from which the connection will be made, keep the port 0 when the client is behind a firewall.',
          type: 'string',
          default: 0,
        },
        type: {
          description: 'Set the type of stream (e.g. 3d, audio)',
          type: 'string',
          sample: '3d',
        },
        alert: {
          description: 'alerts the client if a new receiver subscribes to this stream',
          default: false,
          type: 'boolen',
        },
        meta: {
          description: 'custom metadata specific to this stream to send to receivers',
          type: 'string',
          default: '',
        },
        token: {
          description: 'Token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        streamID: {
          description: 'ID of the new stream',
          type: 'string',
        },
        IP: {
          description: 'IP address to which the connection shall be made',
          type: 'string',
          optional: true,
        },
        port: {
          description: 'Port to which the connection shall be made',
          type: 'string',
        },
        MTU: {
          description: 'Size of the MTU incl. header. 0 is unlimited',
          type: 'string',
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message, remoteAddress, controlConn) {
      log.warn(`[TRACE] functions.sender.process called from ${remoteAddress}, msgID=${message && message.ID}, token=${message && message.token && message.token.slice(0,8)}`)
      console.trace('[TRACE] sender.process stack')
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      let declaration
      try { declaration = channelLayouts.validate(message) }
      catch (error) { return { statusCode: 1, message: error.message } }
      let i
      let streamID
      let token
      const response = {}
      if (typeof data !== 'object') {
        log.debug('*** sender ***')
        if (('workspace' in message) && ('proto' in message) && ('type' in message) && ((message.proto === 'udp') || (message.proto === 'tcp') || (message.proto === 'ws'))) {
          if (('senderID' in message) && (message.senderID !== '') && (typeof source[message.senderID] !== 'undefined')) {
            streamID = message.senderID
            log.info(`used existing sender streamID: ${streamID}`)
          } else {
            streamID = null
            while ((streamID === null) || (typeof source[streamID] !== 'undefined') || (typeof target[streamID] !== 'undefined')) {
              streamID = Math.floor(Math.random() * 65535 + 1)
              // crypto.createHash('sha256')
              // .update(message.workspace + message.proto + (new Date().getTime()))
              // .digest('hex').substr(0, 7)
            }
            log.info(`created new sender streamID: ${streamID}`)
            streamRelay[streamID] = []
          }
          if ((typeof source[streamID] === 'undefined')
                      || (typeof source[streamID].conn === 'undefined')
                      || (typeof source[streamID].conn.readyState === 'undefined')
                      || (source[streamID].conn.readyState !== 1)) {
            source[streamID] = []
            source[streamID].IP = message.IP
            source[streamID].port = message.port
            source[streamID].proto = message.proto
            source[streamID].workspace = message.workspace
            source[streamID].type = message.type
            source[streamID].time = Date.now()
            source[streamID].from = ''
            // NetMusic3D: tag the control socket that created this sender so
            // cleanupStreamsForConn() can identify the owner on disconnect.
            if (typeof controlConn !== 'undefined') source[streamID].controlConn = controlConn

            // allow from only if app token, otherwise users could post as another user
            if ((typeof message.from !== 'undefined')
                      && (typeof apps[message.token] !== 'undefined')) source[streamID].from = message.from

            if (('alert' in message) && (message.alert === true)) source[streamID].alert = true
            else source[streamID].alert = false

            source[streamID].meta = ''
            if (typeof message.meta !== 'undefined') source[streamID].meta = message.meta
          }

          source[streamID].audioLayout = channelLayouts.register(streamID, source[streamID], declaration)

          // if exists, remove streamID from streams in this tokens streamList
          for (token in tokens) {
            if (token) {
              for (i in tokens[token].streams) {
                if (tokens[token].streams[i] === streamID) tokens[token].streams.splice(i, 1)
              }
            }
          }

          // if exists, remove streamID from streams in this apps streamList
          for (token in apps) {
            if (token) {
              for (i in apps[token].streams) {
                if (apps[token].streams[i] === streamID) apps[token].streams.splice(i, 1)
              }
            }
          }

          // make sure stream is allowed and not rejected
          if (typeof tokens[message.token] !== 'undefined') tokens[message.token].streams.push(streamID)

          // make sure stream is allowed and not rejected in case of an app
          if (typeof apps[message.token] !== 'undefined') apps[message.token].streams.push(streamID)

          if (!(('senderID' in message) && (message.senderID !== '') && (typeof source[message.senderID] !== 'undefined'))) {
            serverFunctions.update.process(streamID)
          }

          response.statusCode = 0
          response.port = port[message.proto]
          response.streamID = streamID
          response.audioLayout = source[streamID].audioLayout
          response.MTU = MTU
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.listStreams = {
    info: {
      name: 'listStreams',
      description: 'list existing stream',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'listStreams',
        },
        workspaces: {
          description: 'Name of the workspace (or an array thereof) see the streams of. Leave empty or omit to search all workspaces.',
          type: 'array',
          default: [],
          sample: ['Holodeck'],
        },
        types: {
          description: 'Restict listing to a particular type of stream (e.g. 3d, audio). If the parameter is omitted all stream types will be listed',
          type: 'array',
          default: [],
          sample: ['3d'],
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        senderList: {
          description: 'array of streamID/user/apps/type/meta/workspace of the streams that will be sent',
          type: 'array',
        },
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })

      log.debug('*** listStreams ***')
      const response = {}
      let workspace
      const streamListElement = {}
      let userApps
      const workMessage = message
      if (typeof data !== 'object') {
        if (!('workspaces' in workMessage)) workMessage.workspaces = []
        if (typeof workMessage.workspaces === 'string') workMessage.workspaces = [workMessage.workspaces]
        if (!Array.isArray(workMessage.workspaces)) workMessage.workspaces = []

        // limit to workspaces a user has access to
        let ownerWorkspace = await knex('workspaces')
          .where('owner_id', '=', data)
          .catch((error) => {
            throw error
          })
        ownerWorkspace.forEach((value, key) => { ownerWorkspace[key] = value.workspace_name })

        let userWorkspace = await knex('group_user')
          .select({ workspaceName: 'workspaces.workspace_name' })
          .join('group_workspace', 'group_user.group_id', '=', 'group_workspace.group_id')
          .join('workspaces', 'group_workspace.workspace_id', '=', 'workspaces.id')
          .where('user_id', '=', data)
          .catch((error) => {
            throw error
          })
        userWorkspace.forEach((value, key) => { userWorkspace[key] = value.workspaceName })
        userWorkspace = [...userWorkspace, ...ownerWorkspace]
        userWorkspace = [...new Set(userWorkspace)];

        if (workMessage.workspaces.length > 0) {
          for (workspace in userWorkspace) {
            if (!workMessage.workspaces.includes(userWorkspace[workspace])) {
              delete userWorkspace[workspace]
            }
          }
          userWorkspace = userWorkspace.filter((value) => value)
        }

        if (typeof workMessage.types === 'string') workMessage.types = [workMessage.types]
        if (!Array.isArray(workMessage.types)) workMessage.types = []

        response.senderList = []
        for (workspace in userWorkspace) {
          if (workspace) {
            for (const key in source) {
              if (source[key].workspace === userWorkspace[workspace]) {
                if ((workMessage.types.length === 0) || (workMessage.types.includes(source[key].type))) {
                  streamListElement.streamID = parseInt(key, 10)
                  // add usernames and app names to the specific streams
                  userApps = findApps(streamListElement.streamID)
                  streamListElement.user = userApps.user
                  streamListElement.apps = userApps.apps
                  streamListElement.type = source[key].type
                  streamListElement.meta = source[key].meta
                  streamListElement.audioLayout = source[key].audioLayout || null
                  streamListElement.workspace = source[key].workspace
                  response.senderList.push({ ...streamListElement })
                }
              }
            }
          }
        }
        response.statusCode = 0
        return (response)
      }
      return (data)
    },
  }


  functions.streamInfo = {
    info: {
      name: 'streamInfo',
      description: 'get information about a stream',
      version: '1.0.1.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'streamInfo',
        },
        streamID: {
          description: 'ID of the stream to get information about',
          type: 'string',
          sample: '$$sender.streamID',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        info: {
          description: 'information about the stream(streamID/user/apps/type/meta/workspace)',
          type: 'object',
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      let streamID
      let response
      let token
      let key
      if (typeof data !== 'object') {
        if (('streamID' in message) && ((typeof source[message.streamID] !== 'undefined') || (typeof target[message.streamID] !== 'undefined'))) {
          streamID = message.streamID
          response = {}
          response.statusCode = 0
          response.info = {}

          for (token in tokens) {
            if (token) {
              for (key in tokens[token].streams) {
                if (tokens[token].streams[key] === streamID) {
                  response.info.user = users[tokens[token].user].username
                  break
                }
              }
            }
          }
          for (token in apps) {
            if (token) {
              for (key in apps[token].streams) {
                if (apps[token].streams[key] === streamID) {
                  response.info.apps = apps[token].name
                  break
                }
              }
            }
          }
          if (typeof source[streamID] !== 'undefined') {
            response.info.proto = source[streamID].proto
            response.info.workspace = source[streamID].workspace
            response.info.type = source[streamID].type
            response.info.MTU = MTU
            if (typeof response.info.port !== 'undefined') response.info.port = source[streamID].port
            if (typeof response.info.IP !== 'undefined') response.info.IP = source[streamID].IP
            response.info.meta = source[streamID].meta
            response.info.audioLayout = source[streamID].audioLayout || null
            response.info.direction = 'source'
          }
          if (typeof target[streamID] !== 'undefined') {
            response.info.proto = target[streamID].proto
            response.info.workspace = target[streamID].workspace
            response.info.type = target[streamID].type
            response.info.MTU = MTU
            if (typeof response.info.port !== 'undefined') response.info.port = target[streamID].port
            if (typeof response.info.IP !== 'undefined') response.info.IP = target[streamID].IP
            response.info.direction = 'target'
          }
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.receiver = {
    info: {
      name: 'receiver',
      description: 'register a new stream as receiver',
      version: '1.0.0.1',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'receiver',
        },
        workspace: {
          description: 'name of the workspace',
          type: 'string',
          sample: 'Holodeck',
        },
        receiverID: {
          description: 'if one wishes to update a stream, set the existing streamID',
          type: 'string',
          default: '',
        },
        streamIDs: {
          description: 'array of stream IDs to receive. if the argument is omitted all streams of a type will be sent.',
          type: 'array',
          default: [],
        },
        proto: {
          description: 'Protocol for the stream to use (udp/tcp/ws)',
          type: 'string',
          default: 'udp',
          sample: 'udp',
        },
        type: {
          description: 'Restict reception to a particular type of stream (e.g. 3d, audio). An empty array or ommiting the value will receive all streams.',
          type: 'array',
          default: [],
          sample: ['3d'],
        },
        alert: {
          description: 'alerts the client if a new stream of this type is created',
          default: false,
          type: 'boolen',
        },
        echo: {
          description: 'recevies streams of the same user if true',
          default: false,
          type: 'boolen',
        },
        subscribe: {
          description: 'to subscribe to all the Stream',
          default: true,
          type: 'boolen',
        },
        IP: {
          description: 'IP address from which the connection will be made (this is usually the IP one gets from the auth function)',
          type: 'string',
        },
        port: {
          description: 'Port from which the connection will be made. This should be 0 for for cases when the client is behind a firewall.',
          type: 'string',
          default: 0,
        },
        meta: {
          description: 'custom metadata specific to this stream to send to senders',
          type: 'string',
          default: '',
        },
        token: {
          description: 'token for the user or app to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        streamID: {
          description: 'new streamID that designates the receiver',
          type: 'string',
        },
        streamList: {
          description: 'array of streamID/user/apps [array of app names]/type/meta of the streams that will be sent',
          type: 'array',
        },
        IP: {
          description: 'IP to which the connection of the client shall be made',
          type: 'string',
          optional: true,
        },
        port: {
          description: 'Port to which the connection will be made',
          type: 'string',
        },
        proto: {
          description: 'Protocol for the stream to use (udp/tcp/ws)',
          type: 'string',
          sample: 'udp',
        },
        MTU: {
          description: 'Size of the MTU incl. header. 0 is unlimited',
          type: 'integer',
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message, remoteAddress, controlConn) {
      try {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      let sourceID
      let stream
      let streamListElement = {}
      let userApps
      let streamID
      let token
      let i
      let response = {}
      const workMessage = message

      if (typeof data !== 'object') {
        log.debug('*** receiver ***')
        if ((typeof workMessage === 'object') && ('workspace' in workMessage)) {
          // ToDo: check if IP is given
          if (!('port' in workMessage)) workMessage.port = 0
          if (!('subscribe' in workMessage)) workMessage.subscribe = true
          // get appropriate streamIDs
          if (!('streamIDs' in workMessage) || (workMessage.streamIDs.length === 0)) {
            workMessage.streamIDs = []
            for (sourceID in source)
              if ((workMessage.workspace === source[sourceID].workspace)
                  && (!('type' in workMessage)
                    || (workMessage.type.length === 0)
                    || (workMessage.type.includes(source[sourceID].type))))
                workMessage.streamIDs.push(parseInt(sourceID, 10))
          }

          // remove all streamIDs that are not in source (we silently drop
          // streamID's in case they have disappeared during the time it takes to
          // query and bring them up...)
          workMessage.streamIDs = workMessage.streamIDs.filter((streamID) => typeof source[streamID] !== 'undefined')
          // add usernames to the specific streams
          workMessage.streamList = []
          for (const senderID of workMessage.streamIDs) {
              streamListElement = {}
              streamListElement.streamID = parseInt(senderID, 10)
              streamListElement.type = source[senderID].type
              streamListElement.meta = source[senderID].meta
                  streamListElement.audioLayout = source[senderID].audioLayout || null

              // add apps processing list for streams that are processed, otherwise leave empty
              // walk through source from tags until we find user, add apps and user
              userApps = findApps(senderID)
              streamListElement.user = userApps.user
              streamListElement.apps = userApps.apps

              // receive streams of the same user if echo is enabled
              if (((typeof tokens[workMessage.token] !== 'undefined')
                  && (users[tokens[workMessage.token].user].username !== streamListElement.user)
                  && ((!('echo' in workMessage)) || (('echo' in workMessage) && (workMessage.echo !== true))))
                  || (('echo' in workMessage) && (workMessage.echo === true))
                  || ((typeof apps[workMessage.token] !== 'undefined')
                  && ((!('echo' in workMessage)) || (('echo' in workMessage) && (workMessage.echo !== true))))) {
                workMessage.streamList.push(streamListElement)
              } else log.info(`skipping stream from same user ${senderID}`)
          }

          // give error message if we dont have a streamID and are also not
          // expecting updates on streams
          // var t =  typeof message['alert'] !== 'undefined';
          if ((workMessage.streamIDs.length < 1) && ((typeof workMessage.alert === 'undefined')
              || !((typeof workMessage.alert !== 'undefined') && (workMessage.alert === true)))) {
            // console.log(message);
            log.warn(`[TRACE] receiver.process FAIL (no streamIDs and alert!=true) msgID=${message && message.ID} streamIDs=${JSON.stringify(workMessage.streamIDs)} alert=${workMessage.alert}`)
            return getErrorMessage(7)
          }

          if (('receiverID' in workMessage) && (workMessage.receiverID !== '') && (typeof target[workMessage.receiverID] !== 'undefined')) {
            streamID = workMessage.receiverID
            log.info(`used existing receiver streamID: ${streamID}`)
            // console.log(target[streamID]);
          } else {
            // create a new target streamID
            streamID = null
            while ((streamID === null) || (typeof source[streamID] !== 'undefined') || (typeof target[streamID] !== 'undefined')) {
              streamID = Math.floor(Math.random() * 65535 + 1)
              // streamID = crypto.createHash('sha256')
              // .update(workMessage.workspace + workMessage.proto + (new Date().getTime()))
              // .digest('hex').substr(0, 7)
            }
            log.info(`created new receiver streamID: ${streamID}`)
          }

          if ((typeof target[streamID] === 'undefined')
                        || ((target[streamID].proto === 'ws')
                      && ((typeof target[streamID].conn === 'undefined')
                        || (typeof target[streamID].conn.readyState === 'undefined')
                        || (target[streamID].conn.readyState !== 1)))
                      || ((target[streamID].proto === 'udp')
                        && (target[streamID].port === 0))
                      || ((target[streamID].proto === 'tcp')
                        && (target[streamID].port === 0))) {
            // put data into the target stream array & overwrite if existing
            target[streamID] = []
            target[streamID].IP = workMessage.IP
            target[streamID].port = workMessage.port
            target[streamID].proto = workMessage.proto
            target[streamID].workspace = workMessage.workspace
            // NetMusic3D: tag the control socket that created this receiver so
            // cleanupStreamsForConn() can identify the owner on disconnect.
            if (typeof controlConn !== 'undefined') target[streamID].controlConn = controlConn
            // console.log(target[streamID]);

            if (('alert' in workMessage) && (workMessage.alert === true)) target[streamID].alert = true
            else target[streamID].alert = false

            if (('echo' in workMessage) && (workMessage.echo === true)) target[streamID].echo = true
            else target[streamID].echo = false

            if ('type' in workMessage) target[streamID].type = workMessage.type
            else target[streamID].type = []

            target[streamID].meta = ''
            if (typeof workMessage.meta !== 'undefined') target[streamID].meta = workMessage.meta

            target[streamID].time = Date.now()
          }

          // if exists, remove streamID from streams in this tokens streamList
          for (token in tokens) {
            if (token) {
              for (i in tokens[token].streams) {
                if (tokens[token].streams[i] === streamID) tokens[token].streams.splice(i, 1)
              }
            }
          }

          // if exists, remove streamID from streams in this apps streamList
          for (token in apps) {
            if (token) {
              for (i in apps[token].streams) {
                if (apps[token].streams[i] === streamID) apps[token].streams.splice(i, 1)
              }
            }
          }

          // make sure stream is allowed and not rejected
          if (typeof tokens[workMessage.token] !== 'undefined') tokens[workMessage.token].streams.push(streamID)

          // make sure stream is allowed and not rejected in case of an app
          if (typeof apps[workMessage.token] !== 'undefined') apps[workMessage.token].streams.push(streamID)

          // designate streams to be directly relayed ot this target
          log.info(streamRelay, 'streamRelay')
          if (workMessage.subscribe) {
            for (const subscribedStream of workMessage.streamList) {
                // send subscriber message to sender streams that are newly subscribed to
                if (typeof streamRelay[subscribedStream.streamID] !== 'undefined') {
                  if (typeof streamRelay[subscribedStream.streamID][streamID] === 'undefined') {
                    // eslint-disable-next-line max-len
                    serverFunctions.subscriber.process(subscribedStream.streamID, streamID)
                  }
                  streamRelay[subscribedStream.streamID][streamID] = []
                }
            }
          }

          // create result for client to connect as a receiver
          response = {}
          response.statusCode = 0
          response.port = port[workMessage.proto]
          response.proto = workMessage.proto
          response.streamID = streamID
          response.streamList = workMessage.streamList
          response.MTU = MTU
          // console.log(message['proto'],port[message['proto']],response);
          // console.log(port);
          return (response)
        }
        log.warn(`[TRACE] receiver.process FAIL (no workspace) msgID=${message && message.ID} workMessage=${JSON.stringify(workMessage)}`)
        return getErrorMessage(3)
      }
      log.warn(`[TRACE] receiver.process FAIL (auth) msgID=${message && message.ID} data=${JSON.stringify(data)}`)
      return (data)
      } catch (e) {
        log.warn(`[TRACE] receiver.process THREW msgID=${message && message.ID} err=${e && e.message} stack=${e && e.stack}`)
        throw e
      }
    },
  }

  functions.subscribe = {
    info: {
      name: 'subscribe',
      description: 'subscribe additional streams to an existing receiver',
      version: '1.0.0.1',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'subscribe',
        },
        receiverID: {
          description: 'set the existing receiver streamID',
          type: 'string',
          sample: '$$receiver.streamID',
        },
        streamIDs: {
          description: 'array of stream IDs to receive. new streams will be added to existing already subscribed streams.',
          type: 'array',
          default: [],
          sample: ['$$sender.streamID'],
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        streamList: {
          description: 'array of streamID/user/apps/type/meta of the streams that will be sent',
          type: 'array',
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      let sourceID
      let s
      let t
      let stream
      let streamListElement = {}
      let userApps
      // create result for client to connect as a receiver
      let response = {}
      const workMessage = message

      // *** ToDo: Only allow user to get streams with correct access permissions */

      if (typeof data !== 'object') {
        log.debug('*** subscribe ***')
        const receiverKey = workMessage.receiverID
        log.warn(`[TRACE] subscribe check receiverID=${receiverKey} targetDefined=${typeof target[receiverKey] !== 'undefined'} targetKeys=${Object.keys(target).slice(0, 20).join(',')}`)
        if ((('receiverID' in workMessage) && (workMessage.receiverID !== '') && (typeof target[workMessage.receiverID] !== 'undefined'))) {
          // get all streamIDs if no list is given
          if (!('streamIDs' in workMessage) || (workMessage.streamIDs.length === 0)) {
            workMessage.streamIDs = []
            for (sourceID in source) {
              if (!('type' in target[workMessage.receiverID])
                  || (target[workMessage.receiverID].type.length === 0)
                  || (target[workMessage.receiverID].type.includes(source[sourceID].type)))
                workMessage.streamIDs.push(parseInt(sourceID, 10))
            }
          }


          // add the already subscribed streams
          for (s in streamRelay) {
            if (s) {
              s = parseInt(s, 10)
              for (t in streamRelay[s]) {
                if ((parseInt(t, 10) === workMessage.receiverID)
                    && (!workMessage.streamIDs.includes(s))) {
                  workMessage.streamIDs.push(s)
                }
              }
            }
          }

          // remove all streamIDs that are not in source (we silently drop
          // streamID's in case they have disappeared during the time it takes
          // to query and bring them up...)
          workMessage.streamIDs = workMessage.streamIDs.filter((streamID) => streamID in source)

          // add usernames to the specific streams
          workMessage.streamList = []
          for (const senderID of workMessage.streamIDs) {
              streamListElement = {}
              streamListElement.streamID = parseInt(senderID, 10)
              streamListElement.type = source[senderID].type
              streamListElement.meta = source[senderID].meta
                  streamListElement.audioLayout = source[senderID].audioLayout || null

              // add apps processing list for streams that are processed, otherwise leave empty
              // walk through source from tags until we find user, add apps and user
              userApps = findApps(senderID)
              streamListElement.user = userApps.user
              streamListElement.apps = userApps.apps

              workMessage.streamList.push(streamListElement)
          }

          // designate streams to be directly relayed ot this target
          for (const subscribedStream of workMessage.streamList) {
              // send subscriber message to sender streams that are newly subscribed to
              if (typeof streamRelay[subscribedStream.streamID][workMessage.receiverID] === 'undefined') serverFunctions.subscriber.process(subscribedStream.streamID, message.receiverID)
              streamRelay[subscribedStream.streamID][workMessage.receiverID] = []
          }

          // create result for client to connect as a receiver
          response = {}
          response.statusCode = 0
          response.streamList = workMessage.streamList
          if (globalConfig.debug) log.debug(response, 'response')
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.unsubscribe = {
    info: {
      name: 'unsubscribe',
      description: 'unsubscribe streams from an existing receiver',
      version: '1.0.1.0',
      author: 'Robert Pahle, Abhishek Khanna',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'unsubscribe',
        },
        receiverID: {
          description: 'set the existing receiver streamID',
          type: 'number',
          sample: '$$receiver.streamID',
        },
        streamIDs: {
          description: 'array of stream IDs to unsubscribe.',
          type: 'array',
          sample: ['$$sender.streamID'],
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        streamList: {
          description: 'array of streamID of the streams that were deleted',
          type: 'array',
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      let s
      let t
      let response = {}
      const workMessage = message
      if (typeof data !== 'object') {
        log.debug('*** unsubscribe ***')
        if ((typeof workMessage.streamIDs === 'number') || (Array.isArray(workMessage.streamIDs))) { log.info(workMessage) }

        if ((('receiverID' in workMessage) && (typeof workMessage.receiverID === 'number') && (typeof target[workMessage.receiverID] !== 'undefined'))
                  && (('streamIDs' in workMessage) && ((typeof workMessage.streamIDs === 'number') || (Array.isArray(workMessage.streamIDs))))) {
          // unsubscribe streams
          workMessage.streamList = []
          for (s in streamRelay) {
            if (s) {
              s = parseInt(s, 10)
              for (t in streamRelay[s]) {
                if (t) {
                  t = parseInt(t, 10)
                  if ((t === workMessage.receiverID) && (workMessage.streamIDs.includes(s))) {
                    workMessage.streamList.push(s)
                    delete streamRelay[s][t]
                    // send dropped message to sender streams to inform them
                    // the receiver stopped requesting that stream.
                    serverFunctions.dropped.process(s, t)
                    // if (Object.keys(streamRelay[s]).length === 0) delete streamRelay[s]
                  }
                }
              }
            }
          }

          // create result with the list of all removed streams
          response = {}
          response.statusCode = 0
          response.streamList = workMessage.streamList
          return (response)
        }
        return getErrorMessage(3)
      }
      return (data)
    },
  }

  functions.setConfig = {
    info: {
      name: 'setConfig',
      description: 'set a server config',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'setConfig',
        },
        config: {
          description: 'the parameter that should be set',
          type: 'string',
          sample: 'debug',
        },
        context: {
          description: 'context that this cofiguration applies to global (server global settings), profile (global user specific settings), app (app global settings), or private (app user specific settings), if omitted or empty it is a global configuration parameter',
          type: 'string',
          default: 'global',
        },
        app: {
          description: 'an app name that this cofiguration applies to, can be omitted or empty for global or profile configuration parameters',
          type: 'string',
          default: '',
        },
        user: {
          description: 'an user name that this cofiguration applies to, can be omitted or empty for global or app configuration parameters, only an admin can set this parameter, otherwise the logged in username will be taken.',
          type: 'string',
          default: '',
        },
        value: {
          description: 'value to apply to the parameter, all parameters are stored as strings, but are applied in the defined type',
          type: 'string',
          sample: 'true',
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      if (typeof data !== 'object') {
        log.debug('*** setGlobalSetting ***')
        const workMessage = message
        if (typeof data === 'number') {
          // check if user
          const admin = await knex('users')
            .first('admin')
            .where('id', data)
            .catch((error) => {
              throw error
            })
          if (admin.admin) {
            switch (workMessage.context) {
              case 'global':
                // Todo: get from database and allow only if exists in database
                // Todo: ACLs?
                switch (workMessage.type) {
                  case 'boolean':
                    // eslint-disable-next-line eqeqeq
                    if (workMessage.value == 'true') workMessage.value = true; else workMessage.value = false
                    break
                  default:
                    break
                }
                log.info(`setting variable: ${workMessage.config} to value: ${workMessage.value}`)
                globalConfig[workMessage.config] = workMessage.value
                break
              default:
                break
            }
          } else return getErrorMessage(16)
        }
        const response = {}
        response.statusCode = 0
        return (response)
      }
      return (data)
    },
  }

  functions.disconnect = {
    info: {
      name: 'disconnect',
      description: 'disconnect a stream or several streams for the logged in user',
      version: '1.2.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'disconnect',
        },
        workWorkspaces: {
          description: 'name of the workspace to search for source streams (an empty array indicates all workspaces), it is ignored when specific streamIDs are given',
          type: 'array',
          default: [],
        },
        types: {
          description: 'source stream types to search (an empty array indicates all stream types), it is ignored when specific streamIDs are given',
          type: 'array',
          default: [],
        },
        streamIDs: {
          description: 'ID\'s of the streams to discard (if an empty array is given all source streams that match workspace and type will be discarded)',
          type: 'array',
          default: [],
        },
        token: {
          description: 'token for the user to authenticate',
          type: 'string',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        streamList: {
          description: 'streams that were disconnected',
          type: 'array',
          sample: [],
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      log.debug('*** disconnect ***')
      log.info(message, 'message')
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })
      let streamIDs = []
      let allStreams = []
      let types = []
      let workWorkspaces = []
      let user
      let token
      let streamID
      let stream
      let streamKey
      let response


      if (typeof data !== 'object') {
        // first find all streamID's that we want to disconnect
        if ((!('streamIDs' in message)) || (Array.isArray(message.streamIDs) && (message.streamIDs.length === 0))) {
          // make sure we can use the types and workspaces
          if (('types' in message) && Array.isArray(message.types) && (message.types.length > 0)) types = types.concat(message.types)
          if (('types' in message) && (typeof message.types === 'string')) types.push(message.types)
          if (('workspaces' in message) && Array.isArray(message.workspaces) && (message.workspaces.length > 0)) workWorkspaces = workWorkspaces.concat(message.workspaces)
          if (('workspaces' in message) && (typeof message.workspaces === 'string')) workspaces.push(message.workspaces)

          // limit to workspaces a user has access to
          let userWorkspace = await knex('group_user')
            .select({ workspaceName: 'workspaces.workspace_name' })
            .join('group_workspace', 'group_user.group_id', '=', 'group_workspace.group_id')
            .join('workspaces', 'group_workspace.workspace_id', '=', 'workspaces.id')
            .where('user_id', '=', data)
            .catch((error) => {
              throw error
            })
          userWorkspace.forEach((value, key) => { userWorkspace[key] = value.workspaceName })

          if (workWorkspaces.length > 0) {
            for (const workspace in userWorkspace) {
              if (!workWorkspaces.includes(userWorkspace[workspace])) {
                delete userWorkspace[workspace]
              }
            }
            userWorkspace = userWorkspace.filter((value) => value)
          }

          workWorkspaces = userWorkspace

          if (typeof tokens[message.token] !== 'undefined') {
            // find user for the submitted token
            user = tokens[message.token].user

            // find all streamID's for that user
            for (token in tokens) {
              if (user === tokens[token].user) {
                log.info({ streams: tokens[token].streams }, 'streams in token')
                allStreams = allStreams.concat(tokens[token].streams)
              }
            }
            // check if streamID is in correct workspace and of correct type
            for (streamID in allStreams) {
              if (streamID) {
                if ((typeof source[allStreams[streamID]] !== 'undefined')
                    && (types.includes(source[allStreams[streamID]].type) || types.length === 0)
                    && (workWorkspaces.includes(source[allStreams[streamID]].workspace)
                    || workWorkspaces.length === 0)) {
                  streamIDs = streamIDs.concat([allStreams[streamID]])
                }
                if ((typeof target[allStreams[streamID]] !== 'undefined')
                    && (types.includes(target[allStreams[streamID]].type) || types.length === 0)
                    && (workWorkspaces.includes(target[allStreams[streamID]].workspace)
                  || workWorkspaces.length === 0)) streamIDs = streamIDs.concat([allStreams[streamID]])
              }
            }
          }

          // find all streamID's for that app
          if (typeof apps[message.token] !== 'undefined') {
            allStreams = apps[message.token].streams
            for (streamID in allStreams) {
              if (streamID) {
                if (globalConfig.debug) log.debug(`disconnect streamID: ${allStreams[streamID]}`)
                // check if streamID is in correct workspace and of correct type
                if ((typeof source[allStreams[streamID]] !== 'undefined')
                    && (types.includes(source[allStreams[streamID]].type) || types.length === 0)
                    && (workWorkspaces.includes(source[allStreams[streamID]].workspace)
                  || workWorkspaces.length === 0)) streamIDs = streamIDs.concat([allStreams[streamID]])
                if ((typeof target[allStreams[streamID]] !== 'undefined')
                    && (types.includes(target[allStreams[streamID]].type) || types.length === 0)
                    && (workWorkspaces.includes(target[allStreams[streamID]].workspace)
                  || workWorkspaces.length === 0)) streamIDs = streamIDs.concat([allStreams[streamID]])
              }
            }
          }
        } else {
          // ToDo: Make sure that the user owns the streamIDs
          if (Array.isArray(message.streamIDs)) streamIDs = message.streamIDs
          if (typeof message.streamIDs === 'string') streamIDs = [message.streamIDs]
        }
        response = {}
        response.statusCode = 0
        response.streamList = streamIDs
        for (streamKey in streamIDs) {
          if (streamKey) {
            streamID = streamIDs[streamKey]
            log.info(`deleting: ${streamID}`)
            if ((typeof source[streamID] !== 'undefined') || (typeof target[streamID] !== 'undefined')) {
              log.info(`cleaning up stream ${streamID}`)
              // *** ToDo: in addition,need to make sure that the actual connection is disconnected
              if ((typeof source[streamID] !== 'undefined')
                                && (typeof source[streamID].IP !== 'undefined')
                                && (typeof source[streamID].port !== 'undefined')) {
                if ((typeof connections[source[streamID].IP] !== 'undefined')
                                && (typeof connections[source[streamID].IP][source[streamID].port] !== 'undefined')
                                && (typeof connections[source[streamID].IP][source[streamID].port].conn !== 'undefined')) {
                  delete connections[source[streamID].IP][source[streamID].port].conn
                  delete connections[source[streamID].IP][source[streamID].port].time
                  delete connections[source[streamID].IP][source[streamID].port]
                  if (Object.keys(connections[source[streamID].IP]).length === 0) {
                    delete connections[source[streamID].IP]
                  }
                }
                // *** ToDo: disconnect all receivers as well
                // announce to receivers that the stream is stale
                serverFunctions.stale.process(streamID)

                delete streamRelay[streamID]
                delete source[streamID]
                channelLayouts.remove(streamID)
                // *** ToDo: also delete all receivers that have only this source?
              }
            }

            // remove stream if it is a target for the stream relay
            if (typeof target[streamID] !== 'undefined') {
              for (stream in streamRelay) {
                if (streamID in streamRelay[stream]) {
                // send dropped message to senders
                  serverFunctions.dropped.process(stream, streamID)
                  delete streamRelay[stream][streamID]
                }
              }
              delete target[streamID]
            }

            // remove streams from user session list
            for (token in tokens) {
              if (tokens[token].streams.indexOf(streamID) !== -1) {
                tokens[token].streams.splice(tokens[token].streams.indexOf(streamID), 1)
              }
            }
            // remove streams from apps session list
            for (token in apps) {
              if (apps[token].streams.indexOf(streamID) !== -1) {
                apps[token].streams.splice(apps[token].streams.indexOf(streamID), 1)
              }
            }
            listStreams()
          } else return getErrorMessage(3)
        }
        return (response)
      }
      return (data)
    },
  }

  functions.expire = {
    info: {
      name: 'expire',
      description: 'expire a user session',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function to select and run',
          type: 'string',
          sample: 'expire',
        },
        token: {
          description: 'token of the user session to expire',
          type: 'string',
          default: '',
        },
      },
      responses: {
        statusCode: {
          description: 'result code of the function',
          type: 'string',
          sample: 0,
        },
        message: {
          description: 'optional status message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(message) {
      const data = await checkAuth(message)
        .catch((error) => {
          throw error
        })

      if (typeof data !== 'object') {
        log.debug('*** expire not implemented ***')
        const response = {}
        response.statusCode = 0
        return response
        // make sure to remove all usersessions and streams,also notify clients of now stale streams

        // plugin/app tokens are not removed but all streams are expired
        /*
          var response = {};
          response['statusCode'] = 0;
          if(('username' in message) && ('password' in message)) {
              var authenticated = 0;
  // check password and username
  // *** ToDo: authenticate via LDAP / oAuth
              for(var key in users)
                  if((users[key]['username']==message['username'])
                    && (users[key]['password']==message['password']))
                      authenticated = key;
              if(authenticated!=0) {
                  response['token'] = crypto.createHash('sha256')
                      .update(message['username']+message['passwod']+(new Date().getTime()))
                      .digest('hex');
                  response['IP'] = IP;
                  tokens[response['token']] = [];
                  tokens[response['token']]['time'] = Date.now(); // timeout data

                  // holds the user ID for the token
                  tokens[response['token']]['user'] = authenticated;

                  tokens[response['token']]['streams'] = [] // provision for streams that get added
                  tokens[response['token']]['conn'] = conn;
              } else
                  response = getErrorMessage(4);
          } else
              if('token' in message)
                  if(typeof apps[message['token']] !== 'undefined') {
                      response['token'] = message['token']
                      response['IP'] = IP;
                      apps[response['token']]['time'] = Date.now(); // timeout data
                      apps[response['token']]['conn'] = conn;
                  } else
                      response = getErrorMessage(8);
              else {
                  response = getErrorMessage(3);
                  response['message'] = response['message'] + ' (username or password missing)';
              }
          return(response);
  */
      }
      return getErrorMessage(3)
    },
  }

  // All server initiated functions
  serverFunctions.update = {
    info: {
      name: 'update',
      description: 'update a receiver with a new stream from sender',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function that was triggered',
          type: 'string',
          sample: 'update',
        },
        receiverID: {
          description: 'receiverID that matched the new sender',
          type: 'string',
          sample: 0,
        },
        streamID: {
          description: 'streamID that was updated',
          type: 'string',
          sample: 0,
        },
        user: {
          description: 'username of for the stream that is announced',
          type: 'string',
          sample: 0,
        },
        apps: {
          description: 'list of app names that have processed this stream',
          type: 'array',
          sample: 0,
        },
        type: {
          description: 'the type of the stream (e.g. 3d, audio) that was updated',
          type: 'string',
        },
        meta: {
          description: 'metadata from the sender stream',
          type: 'string',
        },
        token: {
          description: 'optional token to authenticate the message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(streamID) {
      // prep response
      const response = {}
      let update = ''
      let u
      let token

      // add apps processing list for streams that are processed, otherwise leave empty
      // walk through source from tags until we find user, add apps and user
      const userApps = findApps(streamID)
      response.function = 'update'
      response.streamID = streamID
      response.user = userApps.user
      response.apps = userApps.apps

      response.type = source[streamID].type
      response.meta = source[streamID].meta
      log.info(response, 'trying to send update')
      // get correct workspace information
      const { workspace } = source[streamID]

      // get targets that requested an alert and send update
      // var t = [];
      for (u in target) {
        if (target[u].alert
            && (target[u].workspace === workspace)
            && ((target[u].type.length === 0)
            || (target[u].type.includes(source[streamID].type)))) {
          u = parseInt(u, 10)
          response.receiverID = u
          update = JSON.stringify(response)
          for (token in tokens) {
            if (tokens[token].streams.includes(u)) {
              if (((users[tokens[token].user].username !== response.user)
                                  && (target[u].echo !== true))
                                  || (target[u].echo === true)) {
                log.info(`updating client: ${token} : ${u}`)
                if (typeof tokens[token].conn.write === 'function') tokens[token].conn.write(update)
                if ((typeof tokens[token].conn.send === 'function') && (typeof tokens[token].conn.readyState !== 'undefined') && (tokens[token].conn.readyState === 1)) tokens[token].conn.send(update)
              } else log.info('skipping stream from same user.')
            }
          }
          for (token in apps) {
            if (apps[token].streams.includes(u)) {
              if ((!response.apps.includes(apps[token].name)
                                  && (target[u].echo !== true))
                                  || (target[u].echo === true)) {
                log.info(`updating app client: ${token} : ${u}`)
                if (typeof apps[token].conn.write === 'function') apps[token].conn.write(update)
                if ((typeof apps[token].conn.send === 'function') && (typeof apps[token].conn.readyState !== 'undefined') && (apps[token].conn.readyState === 1)) apps[token].conn.send(update)
              } else log.info('skipping stream from same app.')
            }
          }
        }
      }
    },
  }

  serverFunctions.subscriber = {
    info: {
      name: 'subscriber',
      description: 'Update a sender with a new stream that subscribed.',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function that was triggered',
          type: 'string',
          sample: 'subscriber',
        },
        senderID: {
          description: 'senderID that the receiver subscribed to',
          type: 'string',
          sample: 0,
        },
        receiverID: {
          description: 'receiverID that subscribed',
          type: 'string',
          sample: 0,
        },
        user: {
          description: 'username of for the stream that is subscribed',
          type: 'string',
          sample: 0,
        },
        app: {
          description: 'app name for the stream that subscribed',
          type: 'array',
          sample: 0,
        },
        meta: {
          description: 'metadata from the receiver stream',
          type: 'string',
        },
        token: {
          description: 'optional token to authenticate the message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(senderID, receiverID) {
      let token
      let userToken
      let appToken
      // prep response
      const response = {}
      response.function = 'subscriber'
      response.receiverID = receiverID
      response.senderID = senderID

      // get user or app name
      for (token in tokens) {
        if (token) {
          if (tokens[token].streams.includes(senderID)) {
            userToken = token
            if (typeof response.user !== 'undefined') break
          }
          if (tokens[token].streams.includes(receiverID)) {
            response.user = users[tokens[token].user].username
            if (typeof userToken !== 'undefined') break
          }
        }
      }


      for (token in apps) {
        if (token) {
          if (apps[token].streams.includes(senderID)) {
            appToken = token
            if (typeof response.app !== 'undefined') break
          }
          if (apps[token].streams.includes(receiverID)) {
            response.app = apps[token].name
            if (typeof appToken !== 'undefined') break
          }
        }
      }

      response.type = target[receiverID].type
      response.meta = target[receiverID].meta
      const update = JSON.stringify(response)
      log.info(`trying to send subscriber update: ${update}`)

      // send update to sender
      if (typeof userToken !== 'undefined') {
        log.info(`updating sender: ${userToken} : ${senderID}`)
        if (typeof tokens[userToken].conn.write === 'function') {
          tokens[userToken].conn.write(update)
          log.info('Finished subscriber update (1).')
        }
        if ((typeof tokens[userToken].conn.send === 'function') && (typeof tokens[userToken].conn.readyState !== 'undefined') && (tokens[userToken].conn.readyState === 1)) {
          tokens[userToken].conn.send(update)
          log.info('Finished subscriber update (2).')
        }
      }
      if (typeof appToken !== 'undefined') {
        log.info(`updating app client: ${appToken} : ${senderID}`)
        if (typeof apps[appToken].conn.write === 'function') apps[appToken].conn.write(update)
        if ((typeof apps[appToken].conn.send === 'function') && (typeof apps[appToken].conn.readyState !== 'undefined') && (apps[appToken].conn.readyState === 1)) apps[appToken].conn.send(update)
      }
    },
  }

  serverFunctions.stale = {
    info: {
      name: 'stale',
      description: 'Update a receiver that stream is stale and not in use anymore. A sender might have dropped or the stream might have timed out.',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function that was triggered',
          type: 'string',
          sample: 'stale',
        },
        streamID: {
          description: 'streamID that is stale',
          type: 'string',
          sample: 0,
        },
        token: {
          description: 'optional token to authenticate message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(streamID) {
      let u
      let token
      const response = {}
      response.function = 'stale'
      response.streamID = streamID

      const update = JSON.stringify(response)
      log.info(`trying to send stale ${update}`)

      // get correct workspace information
      const { workspace } = source[streamID]

      // get subscribed targets and send update (only if receiver wants updates)
      // var t = [];
      const responseApps = Array.isArray(response.apps) ? response.apps : []
      for (u in target) {
        if (target[u].alert && (target[u].workspace === workspace)
            && ((target[u].type.length === 0)
            || (target[u].type.includes(source[streamID].type)))) {
          u = parseInt(u, 10)
          for (token in tokens) {
            if (tokens[token].streams.includes(u)) {
              if (((users[tokens[token].user].username !== response.user)
                                  && (target[u].echo !== true))
                                  || (target[u].echo === true)) {
                log.info(`updating client: ${token} : ${u}`)
                if (typeof tokens[token].conn.write === 'function') tokens[token].conn.write(update)
                if ((typeof tokens[token].conn.send === 'function') && (typeof tokens[token].conn.readyState !== 'undefined') && (tokens[token].conn.readyState === 1)) tokens[token].conn.send(update)
              } else log.info('skipping stream from same user.')
            }
          }
          for (token in apps) {
            if (apps[token].streams.includes(u)) {
              if ((!responseApps.includes(apps[token].name)
                                  && (target[u].echo !== true))
                                  || (target[u].echo === true)) {
                log.info(`updating app client: ${token} : ${u}`)
                if (typeof apps[token].conn.write === 'function') apps[token].conn.write(update)
                if ((typeof apps[token].conn.send === 'function') && (typeof apps[token].conn.readyState !== 'undefined') && (apps[token].conn.readyState === 1)) apps[token].conn.send(update)
              } else log.info('skipping stream from same app.')
            }
          }
        }
      }
    },
  }

  serverFunctions.dropped = {
    info: {
      name: 'dropped',
      description: 'Update a sender that receivers have dropped or unsubscribed.',
      version: '1.0.0.0',
      author: 'Robert Pahle',
      email: 'robert.pahle@gmail.com',
      doc_href: 'https:// dev.nyu-x.org/networktest',
      arguments: {
        function: {
          description: 'function that was triggered',
          type: 'string',
          sample: 'dropped',
        },
        streamID: {
          description: 'receiverID that was dropped',
          type: 'string',
          sample: 0,
        },
        token: {
          description: 'optional token to authenticate message',
          optional: true,
          type: 'string',
        },
      },
    },
    async process(sourceID, receiverID) {
      let token
      const response = {}
      let userToken
      let appToken
      response.function = 'dropped'
      response.streamID = receiverID

      const update = JSON.stringify(response)
      log.info(`trying to send dropped update: ${update}`)

      // get tokens for this stream
      for (token in tokens) {
        if (tokens[token].streams.includes(sourceID)) {
          userToken = token
          break
        }
      }
      for (token in apps) {
        if (apps[token].streams.includes(sourceID)) {
          appToken = token
          break
        }
      }

      // send update to sender
      if (typeof userToken !== 'undefined') {
        log.info(`updating sender: ${userToken} : ${sourceID}`)
        if (typeof tokens[userToken].conn.write === 'function') tokens[userToken].conn.write(update)
        if ((typeof tokens[userToken].conn.send === 'function') && (typeof tokens[userToken].conn.readyState !== 'undefined') && (tokens[userToken].conn.readyState === 1)) tokens[userToken].conn.send(update)
      }
      if (typeof appToken !== 'undefined') {
        log.info(`updating app client: ${appToken} : ${sourceID}`)
        if (typeof apps[appToken].conn.write === 'function') apps[appToken].conn.write(update)
        if ((typeof apps[appToken].conn.send === 'function') && (typeof apps[appToken].conn.readyState !== 'undefined') && (apps[appToken].conn.readyState === 1)) apps[appToken].conn.send(update)
      }
    },
  }

  const receiverLinks = require('./receiver-link')({ source, target, streamRelay, scenarios: receiverScenarios.registry, emit: (event,data) => timingDiagnostics.event(event,data), account: (status,sid,rid,packet) => trafficMetrics.observe('selection',sid,rid,packet,status) })
  const receiverLinkTimer = setInterval(() => receiverLinks.pump(), 2)
  receiverLinkTimer.unref()
  functions.receiverLink = {
    async process(message, remoteAddress, conn) {
      const auth = await checkAuth(message)
      if (typeof auth === 'object') return auth
      const owner = tokens[message.token] || apps[message.token]
      const id = message.receiverID
      if (!owner || owner.conn !== conn || !Number.isInteger(id) || !target[id] || !owner.streams.includes(id)) return { statusCode: 1, message: 'Receiver link requires its owning control connection' }
      if (message.version !== 1) return {statusCode:1,message:'Unsupported receiver link request'}
      // Read-only discovery deliberately omits enabled. Older servers reject it
      // before stop/configure, so a new client cannot stop an old server's test.
      if (message.describe === true) return {statusCode:0,version:1,scope:'receiver-total',...receiverScenarioCatalog}
      if (typeof message.enabled !== 'boolean') return {statusCode:1,message:'Unsupported receiver link request'}
      if (!message.enabled) { receiverLinks.stop(id); return {statusCode:0,version:1} }
      if (typeof message.simulation !== 'boolean' || typeof message.adaptive !== 'boolean' || !Number.isFinite(message.capacityBps) || message.capacityBps<32000 || message.capacityBps>100000000 || !Number.isInteger(message.profile) || !receiverLinks.supportsProfile(message.profile) || !Number.isInteger(message.seed) || message.seed<1 || message.seed>1000000) return {statusCode:1,message:'Invalid receiver link parameters'}
      receiverLinks.configure(id,{simulation:message.simulation,adaptive:message.adaptive,capacityBps:message.capacityBps,profile:message.profile,seed:message.seed})
      return {statusCode:0,version:1,scope:'receiver-total',leaseMs:5000}
    }
  }

  const relayReceiverFeedback = require('./receiver-feedback')({ tokens, apps, source, target, streamRelay })
  functions.receiverFeedback = {
    info: { name: 'receiverFeedback', description: 'Versioned subscribed receiver quality report', version: '1.0.0' },
    async process(message, remoteAddress, conn) {
      const started = timingNow()
      const auth = await checkAuth(message)
      const authenticatedAt = timingNow()
      if (typeof auth === 'object') return auth
      const result = relayReceiverFeedback(message, conn)
      if (result.statusCode === 0) receiverLinks.feedback(message)
      timingDiagnostics.event('feedback_timing', {
        senderID: message.senderID, receiverID: message.receiverID,
        epoch: message.epoch, sequence: message.sequence,
        authMs: authenticatedAt - started, totalMs: timingNow() - started,
        status: result.statusCode, delivered: result.delivered || 0,
      })
      return result
    },
  }

  async function processControlMessage(message, remoteAddress, conn) {
    if (!(('function' in message) && (message.function in functions))) return getErrorMessage(2)
    if (message.function === 'sender' || message.function === 'receiver') {
      log.warn(`[TRACE] processControlMessage dispatch func=${message.function} ID=${message.ID} from=${remoteAddress} connPort=${conn && conn.remotePort}`)
    }

    try {
      const controlResult = await Promise.race([
        message.function === 'auth'
          ? functions[message.function].process(message, remoteAddress, conn)
          : functions[message.function].process(message, remoteAddress, conn),
        new Promise((resolve) => {
          setTimeout(() => resolve(getErrorMessage(9)), 5000)
        }),
      ])
      return controlResult
    } catch (err) {
      log.error(err, `error while processing control message ${message.function}`)
      return getErrorMessage(9)
    }
  }

  function handleControlConnection(conn) {
    if (typeof conn.remoteAddress !== 'undefined') {
      const remoteAddress = conn.remoteAddress.replace(/^.*:/, '')
      const { remotePort } = conn
      let controlBuffer = ''

      function extractControlMessages() {
        const messages = []
        let index = 0
        while (index < controlBuffer.length) {
          while ((index < controlBuffer.length) && /\s/.test(controlBuffer[index])) index += 1
          if (index >= controlBuffer.length) {
            controlBuffer = ''
            break
          }

          const first = controlBuffer[index]
          if ((first !== '{') && (first !== '[')) {
            const nextObject = controlBuffer.indexOf('{', index + 1)
            const nextArray = controlBuffer.indexOf('[', index + 1)
            let nextStart = -1
            if (nextObject === -1) nextStart = nextArray
            else if (nextArray === -1) nextStart = nextObject
            else nextStart = Math.min(nextObject, nextArray)

            if (nextStart === -1) {
              controlBuffer = ''
              break
            }
            index = nextStart
            continue
          }

          let depth = 0
          let inString = false
          let escaped = false
          let end = -1
          for (let i = index; i < controlBuffer.length; i += 1) {
            const ch = controlBuffer[i]
            if (inString) {
              if (escaped) escaped = false
              else if (ch === '\\') escaped = true
              else if (ch === '"') inString = false
              continue
            }

            if (ch === '"') {
              inString = true
              continue
            }
            if ((ch === '{') || (ch === '[')) depth += 1
            else if ((ch === '}') || (ch === ']')) {
              depth -= 1
              if (depth === 0) {
                end = i + 1
                break
              }
            }
          }

          if (end === -1) {
            controlBuffer = controlBuffer.slice(index)
            return messages
          }

          const raw = controlBuffer.slice(index, end)
          try {
            messages.push(JSON.parse(raw))
          } catch (err) {
            log.error(err, `received malformed control json:${raw}`)
          }
          index = end
        }

        // Trim consumed bytes so already-parsed messages are not re-parsed
        // on the next data event (otherwise the buffer keeps the old JSON and
        // subsequent chunks cause duplicate dispatch of the same message ID).
        if (index >= controlBuffer.length) {
          controlBuffer = ''
        } else if (index > 0) {
          controlBuffer = controlBuffer.slice(index)
        }
        return messages
      }
      // console.log('saving control connection to ' + remoteAddress + ':' + remotePort);
      // controlConnection[remoteAddress] = [];
      // controlConnection[remoteAddress][remotePort]=conn;
      // console.log(controlConnection[remoteAddress][remotePort]);

      // at this point we have a new connection that is not yet authenticated
      log.info(`new client TCP control connection from ${remoteAddress}:${remotePort}`)
      conn.setNoDelay(true)
      conn.setKeepAlive(true)

      conn.on('data', async (data) => {
        const chunk = data.toString('utf8')
        log.info(`tcp control connection data from ${remoteAddress}:${chunk}`)
        controlBuffer += chunk

        const parsedMessages = extractControlMessages()
        for (const message of parsedMessages) {
          let send = await processControlMessage(message, remoteAddress, conn)
          if ('ID' in message) send.ID = message.ID
          try {
            send = JSON.stringify(send)
            log.info(`sending:${send}`)
            conn.write(send)
          } catch (err) {
            log.error(err, 'failed to serialize TCP control response')
          }
        }
      })

      conn.once('close', () => {
        log.info(`tcp control connection from ${remoteAddress} closed`)
        cleanupStreamsForConn(conn, `tcp ${remoteAddress}:${remotePort}`)
      })

      conn.on('error', (err) => {
        log.error(err, `tcp control connection ${remoteAddress} error`)
        cleanupStreamsForConn(conn, `tcp-err ${remoteAddress}:${remotePort}`)
      })
    }
  }

  // fill data list with available objects
  functions.listFunctions.info.responses.functionList.sample = Object.keys(functions)
  functions.listWorkspaces.info.responses.workspaceList.sample = Object.keys(workspaces)
  functions.listServerFunctions.info.responses.functionList.sample = Object.keys(serverFunctions)

  const userList = []
  users.forEach((user) => {
    userList.push(user.username)
  })
  log.info({ functions: functions.listFunctions.info.responses.functionList.sample }, 'functions')
  log.info({ server_functions: Object.keys(serverFunctions) }, 'server functions')
  log.info({ workspaces: functions.listWorkspaces.info.responses.workspaceList.sample }, 'workspaces')
  log.info({ users: userList }, 'users')
  log.info({ apps }, 'apps')


  // TCP control setup
  log.info(`trying to bind tcp control port ${TCPControl}`)

  const TCPControlServer = net.createServer()
  TCPControlServer.on('connection', handleControlConnection)

  TCPControlServer.listen(TCPControl, '0.0.0.0', () => {
    log.info(`tcp control server listening to ${TCPControlServer.address().address}:${TCPControlServer.address().port}`)
  })

  // UDP data transfer setup
  log.info(`trying to bind UDP port ${port.udp}`)

  const UDPDataServer = dgram.createSocket('udp4')

  UDPDataServer.on('error', (err) => {
    log.error(err, 'udp server error')
    // clean up connection ?
    UDPDataServer.close()
  })

  UDPDataServer.on('listening', () => {
    const address = UDPDataServer.address()
    log.info(`udp data server listening ${address.address}:${address.port}`)
  })

  UDPDataServer.bind(port.udp)

  function relayData(msg, remoteAddress, remotePort) {
    const relayStarted = timingNow()
    // check for packet too small before decoding any field
    if (!Buffer.isBuffer(msg) || msg.length < 8) {
      log.error({ msgLength: msg?.length, remoteAddress, remotePort }, 'packet is too small')
      return
    }

    // decode header
    let headerSize = msg.readUInt16LE(0)
    const dataSize = msg.readUInt16LE(2)
    const sourceID = msg.readUInt32LE(4)
    // eslint-disable-next-line no-bitwise
    const decodeHeader = !!(headerSize & 32768)
    // headerSize = headerSize & 32767


    // console.log('sourceID', sourceID, typeof sourceID)

    const last = Date.now()
    // eslint-disable-next-line no-bitwise
    headerSize &= 32767 // *** ToDo: it seems we are already doing this above

    let header
    let data
    let stream
    let headerr
    let headerBuffer
    let types
    let packet
    let message
    let type
    let targetID
    // *** ToDo: validate that this message is truely a sender message that is authenticated
    // console.log(`server got from ${rinfo.address}:${rinfo.port}`);
    // decoding header
    // console.log('message: ',msg);

    // check for packet inconsistent size
    if (msg.length !== 8 + headerSize + dataSize) {
      // console.log('message:', remoteAddress, remotePort, msg.toString())
      let calculatedSize = 0
      let pointer = 0
      // for combined packets we need to match the source/federation id and the overall size
      while (msg.length > calculatedSize) {
        if ((pointer + 4) > msg.length) {
          log.error({ msgLength: msg.length, pointer, remoteAddress, remotePort }, 'combined packet header is truncated')
          return
        }
        calculatedSize += 8
        calculatedSize += msg.readUInt16LE(pointer)
        calculatedSize += msg.readUInt16LE(pointer + 2)
        if (msg.length < calculatedSize) {
          log.error({ msg }, `combined packet has wrong size (${msg.length} vs. ${calculatedSize})`)
          return
        }
        data = Buffer.allocUnsafe(calculatedSize - pointer)
        msg.copy(data, 0, pointer, calculatedSize)
        relayData(data, remoteAddress, remotePort)
        pointer = calculatedSize
      }

      if (msg.length !== calculatedSize) {
        log.error({ msg }, `combined packet has still the wrong size (${msg.length} vs. ${calculatedSize}).`)
        return
      }
      return 'relaydata split end'
    }

    // For senders created with port 0 (firewall/NAT mode), capture the observed endpoint.
    if ((sourceID in source)
        && (source[sourceID].IP === remoteAddress)
        && (source[sourceID].port === 0)
        && (remotePort > 0)) {
      source[sourceID].port = remotePort
    }

    // Enforce that only the registered sender endpoint can publish under sourceID.
    if (sourceID in source) {
      if (source[sourceID].IP !== remoteAddress) {
        if (sourceID !== 0) log.warn(`streamID (${sourceID}) source IP mismatch: got ${remoteAddress}:${remotePort}, expected ${source[sourceID].IP}:${source[sourceID].port}`)
        return 'relaydata unauthorized sender'
      }
      if ((source[sourceID].port !== 0) && (source[sourceID].port !== remotePort)) {
        if (sourceID !== 0) log.warn(`streamID (${sourceID}) source port mismatch: got ${remotePort}, expected ${source[sourceID].port}`)
        return 'relaydata unauthorized sender'
      }
    }

    // log out debug information
    if (globalConfig.debug && (sourceID !== 0)) {
      // datadata = Buffer.allocUnsafe(dataSize)
      // msg.copy(data, 0, 8 + headerSize)
      // console.log('Receiving '+header['ID']+` b${msg.length} h${headerSize} d${dataSize}
      // to ${target[targetID]['IP']}:${target[targetID]['port']}`);
      if (sourceID !== 0) {
        if (typeof source[sourceID] !== 'undefined') {
          // console.log('source[sourceID]', source[sourceID])
          // console.log('message', msg.toString())
          log.info(`receiving ${sourceID} b${msg.length} h${headerSize} d${dataSize} from ${remoteAddress}:${remotePort} (registered ${source[sourceID].IP}:${source[sourceID].port})`)
        } else {
          log.info(`receiving ${sourceID} b${msg.length} h${headerSize} d${dataSize} from ${remoteAddress}:${remotePort} (unknown source)`)
        }
      }
      // console.log(data)
    }

    // decode json header if needed
    if (decodeHeader) {
      header = msg.toString('ascii', 8, headerSize + 8)
      try {
        header = JSON.parse(header)
      } catch (err) {
        log.error(err, 'error occurred during parsing')
        return
      }

      // if we see the 'stamp' variable we will return a ping with the server stamped time
      if (('stamp' in header) && ((sourceID in source) || (sourceID in target))) {
        if (sourceID in source) stream = source[sourceID]
        else stream = target[sourceID]
        data = Buffer.allocUnsafe(dataSize)
        msg.copy(data, 0, 8 + headerSize)

        header.stamp = Date.now()
        headerr = JSON.stringify(header)
        headerr = Buffer.from(headerr)

        headerBuffer = Buffer.alloc(8)
        headerBuffer.writeUInt16LE(headerr.length, 0)
        headerBuffer.writeUInt16LE(data.length, 2)
        headerBuffer.writeUInt32LE(sourceID, 4)

        packet = [headerBuffer, headerr, data]
        message = Buffer.concat(packet)

        switch (stream.proto) {
          case 'udp':
            UDPDataServer.send(message, remotePort, remoteAddress, (err) => {
              if (err) log.error(err, 'socket error during ping')
            })
            break
          case 'tcp':
            stream.conn.write(message)
            break
          case 'ws':
            stream.conn.send(message)
            break
          default:
            log.info('wrong stream')
        }
        if (globalConfig.debug) log.debug(`sending back ${stream.proto} ping:${JSON.stringify(header)}, IP:${remoteAddress}, port${remotePort}`)
        return 'done with echo'
      }
    }


    if (sourceID !== 0 && sourceID in source) trafficMetrics.observe('ingress', sourceID, null, msg, 'received')
    if (sourceID in streamRelay) { // console.log(header['ID']);
      source[sourceID].time = last
      for (targetID in streamRelay[sourceID]) {
        if ((typeof target[targetID] !== 'undefined') && (typeof target[targetID].IP !== 'undefined') && (target[targetID].IP !== '')) {
          if ((typeof target[targetID] !== 'undefined') && (typeof target[targetID].port !== 'undefined') && (target[targetID].port !== 0)) {
            if (globalConfig.debug && sourceID !== 0) {
              log.info(`sending ${sourceID} b${msg.length} h${headerSize} d${dataSize} to ${target[targetID].IP}:${target[targetID].port}`)
              // console.log(data)
            }
            target[targetID].time = last
            const destination = target[targetID]
            const trafficReceiverID = Number(targetID)
            receiverLinks.relay(sourceID,trafficReceiverID,msg,outgoing => {
              const completion = err => {
                if(sourceID !== 0) trafficMetrics.observe('egress',sourceID,trafficReceiverID,outgoing,err?'failed':'completed')
                if(err) log.error(err,'relay send failed')
              }
              if(destination.proto==='udp') {
                if(sourceID!==0) trafficMetrics.observe('egress',sourceID,trafficReceiverID,outgoing)
                const udpSendStarted = timingNow()
                UDPDataServer.send(outgoing,destination.port,destination.IP,err=>{
                  timingDiagnostics.observe('udpCompletion',timingNow()-udpSendStarted,{sourceID})
                  completion(err)
                })
              } else if(destination.proto==='tcp' && destination.conn && !destination.conn.destroyed) {
                if(sourceID!==0) trafficMetrics.observe('egress',sourceID,trafficReceiverID,outgoing)
                destination.conn.write(outgoing,completion)
              } else if(destination.conn && destination.conn.readyState===1) {
                if(sourceID!==0) trafficMetrics.observe('egress',sourceID,trafficReceiverID,outgoing)
                destination.conn.send(outgoing,completion)
              }
            })
          } else if (typeof target[targetID] === 'undefined' && (sourceID !== 0)) log.info(`${targetID} is not registered at all`)
          else {
            types = ''
            for (type in target[targetID].type) {
              if (types === '') types = type
              else types = `${types}, ${type}`
            }
            if (sourceID !== 0) log.info(`no port for stream ${targetID} [${types}], IP:${target[targetID].IP}, Timeout:${target[targetID].time}`)
          }
        } else if (sourceID !== 0) log.info(`no IP for stream ${sourceID}`)
      }
    } else if (sourceID in target) {
      if (globalConfig.debug && (sourceID !== 0)) log.debug(target[sourceID].IP)
      log.debug(`trying to assign port and connections for ${sourceID}, ${remoteAddress}:${remotePort}`)
      if (remoteAddress === target[sourceID].IP) {
        if (globalConfig.debug) log.debug(`target info: ${target[sourceID]}`)
        if (target[sourceID].port === 0) {
          if (sourceID !== 0) log.info(`setting target port for ${remoteAddress} to ${remotePort} protocol ${target[sourceID].proto}`)
          target[sourceID].port = remotePort
          if ((target[sourceID].proto === 'tcp') || (target[sourceID].proto === 'ws')) {
            if (sourceID !== 0) log.info(sourceID, 'adding the connection')
            target[sourceID].conn = connections[remoteAddress][remotePort].conn
            delete connections[remoteAddress][remotePort]
            if ((typeof connections[remoteAddress] !== 'undefined') && (Object.keys(connections[remoteAddress]).length === 0)) delete connections[remoteAddress]
          }
        }
        if (sourceID !== 0) log.info(`no port for stream ${sourceID} [${target[sourceID].type}], IP:${target[sourceID].IP}, Timeout:${target[sourceID].time}`)
      }
    } else if (sourceID !== 0) log.info(`streamID (${sourceID}) not authorized to send`)

    timingDiagnostics.observe('audioRelay', timingNow() - relayStarted, { sourceID, packetID: header && header.i })
    return 'relaydata end'
  }

  UDPDataServer.on('message', (msg, rinfo) => {
    relayData(msg, rinfo.address, rinfo.port)
  })

  function handleDataConnection(conn) {
    const remoteAddress = conn.remoteAddress.replace(/^.*:/, '')
    const { remotePort } = conn
    let buffer = []

    if (typeof connections[remoteAddress] === 'undefined') connections[remoteAddress] = []
    connections[remoteAddress][remotePort] = []
    connections[remoteAddress][remotePort].conn = conn
    connections[remoteAddress][remotePort].time = Date.now()

    // at this point we have a new connection that is not yet authenticated
    log.info(`new TCP data connection from ${remoteAddress}`)
    conn.setNoDelay(true)

    conn.on('data', (msg) => {
      if (msg.length === 65536) {
        buffer.push(msg)
        return
      }
      if (buffer.length > 0) {
        buffer.push(msg)
        relayData(Buffer.concat(buffer), remoteAddress, remotePort)
        buffer = []
      } else relayData(msg, remoteAddress, remotePort)
    })

    conn.once('close', () => {
      // *** ToDo: unset the array element for the connection
      log.info(`tcp data connection from ${remoteAddress} closed`)
    })

    conn.on('error', (err) => {
      // *** ToDo: unset the array element for the connection
      log.error(err, `tcp data connection ${remoteAddress} error`)
    })
  }


  // WS control setup
  log.info(`trying to bind WS control port ${WSControl}`)

  const fileServer = new httpStatic.Server('./public', { cache: 3600 })

  const httpsControlServer = https.createServer(httpsOptions, (req, res) => {
    if (req.url === '/version') {
      res.writeHead(200)
      res.end(`Corelink Server ${serverVersion}`)
    } else {
      log.info(`${req.socket.remoteAddress} ${req.method} ${req.url}`)
      req.addListener('end', () => {
        fileServer.serve(req, res)
      }).resume()
    }
  })
  httpsControlServer.listen(WSControl, '0.0.0.0')

  const wsControlServer = new Ws({ server: httpsControlServer })

  wsControlServer.on('connection', (conn, req) => {
  // const IP = req.headers['x-forwarded-for'].split(/\s*,\s*/)[0];
    const { remoteAddress } = req.socket
    const { remotePort } = req.socket
    let send = ''
    // console.log('saving control connection to ' + remoteAddress + ':' + remotePort);
    // controlConnection[remoteAddress] = [];
    // controlConnection[remoteAddress][remotePort]=conn;
    // console.log(controlConnection[remoteAddress][remotePort]);

    // at this point we have a new connection that is not yet authenticated
    log.info(`new client WS control connection from ${remoteAddress}:${remotePort}`)

    conn.on('message', async (data) => {
      let message
      log.info(`ws connection control from ${remoteAddress}: ${data.toString('utf8')}`)
      try {
        message = JSON.parse(data)
      } catch (err) {
        log.error(err, `received message not a proper JSON:${data.toString()}`)
        return
      }
      send = await processControlMessage(message, remoteAddress, conn)
      if ('ID' in message) send.ID = message.ID
      try {
        send = JSON.stringify(send)
        log.info(`sending:${send}`)
        conn.send(send)
      } catch (err) {
        log.error(err, 'failed to serialize WS control response')
      }
    })

    conn.once('close', () => {
      log.info(`ws control connection from ${remoteAddress} closed`)
      cleanupStreamsForConn(conn, `ws ${remoteAddress}:${remotePort}`)
    })

    conn.on('error', (err) => {
      log.error(err, `ws control connection ${remoteAddress} error`)
      cleanupStreamsForConn(conn, `ws-err ${remoteAddress}:${remotePort}`)
    })
  })

  wsControlServer.on('listening', () => {
    const address = wsControlServer.address()
    log.info(`ws control server listening ${address.address}:${address.port}`)
  })


  // TCP data transfer setup
  log.info(`trying to bind tcp port ${port.tcp}`)


  const TCPDataServer = net.createServer()
  TCPDataServer.on('connection', handleDataConnection)

  TCPDataServer.listen(port.tcp, '0.0.0.0', () => {
    log.info(`tcp data server listening to ${TCPDataServer.address().address}:${TCPDataServer.address().port}`)
  })

  // WS data transfer setup
  log.info(`trying to bind WS port ${port.ws}`)

  const httpsDataServer = https.createServer(httpsOptions, (req, res) => {
    log.info(`new request: ${req.socket.remoteAddress} ${req.method} ${req.url}`)
    res.writeHead(200)
    res.end('Corelink Data Port')
  })
  httpsDataServer.listen(port.ws, '0.0.0.0')

  const WSDataServer = new Ws({ server: httpsDataServer })

  WSDataServer.on('connection', (conn, req) => {
  // const IP = req.headers['x-forwarded-for'].split(/\s*,\s*/)[0];

    const { remoteAddress } = req.socket
    const { remotePort } = req.socket
    log.info(`connected new ws client from ${remoteAddress} port ${remotePort}`)

    if (typeof connections[remoteAddress] === 'undefined') connections[remoteAddress] = []
    connections[remoteAddress][remotePort] = []
    connections[remoteAddress][remotePort].conn = conn
    connections[remoteAddress][remotePort].time = Date.now()

    conn.on('message', (msg) => {
      relayData(msg, remoteAddress, remotePort)
    })

    conn.once('close', () => {
      // *** ToDo: unset the array element for the connection
      delete connections[remoteAddress][remotePort]
      if ((typeof connections[remoteAddress] !== 'undefined') && (Object.keys(connections[remoteAddress]).length === 0)) delete connections[remoteAddress]
      log.info(`--------------- ws data connection from ${remoteAddress} closed`)
    })

    conn.on('error', (err) => {
      // *** ToDo: unset the array element for the connection
      delete connections[remoteAddress][remotePort]
      if ((typeof connections[remoteAddress] !== 'undefined') && (Object.keys(connections[remoteAddress]).length === 0)) delete connections[remoteAddress]
      log.error(err, `ws data connection ${remoteAddress} error`)
    })
  })

  WSDataServer.on('listening', () => {
    const address = WSDataServer.address()
    log.info(`ws data server listening ${address.address}:${address.port}`)
  })

  function timeoutConnections() {
    if (typeof log !== 'undefined') source[0].time = Date.now()

    let IP
    // eslint-disable-next-line no-shadow
    let port
    let token
    let ID
    let sID
    let tID
    const currentTime = Date.now()
    for (IP in connections) {
      if (IP) {
        for (port in connections[IP]) {
        // console.log('connections',connections[IP][port]['time'],connectTimeout,currentTime
        //    ,connections[IP][port]['time'] + connectTimeout - currentTime);
          if (typeof connections[IP][port] === 'undefined') continue
          if (connections[IP][port].time + connectTimeout < currentTime) {
            delete connections[IP][port]
            if ((typeof connections[IP] !== 'undefined') && (Object.keys(connections[IP]).length === 0)) delete connections[IP]
          }
        }
      }
    }
    for (token in tokens) {
      if (tokens[token].time + sessionTimeout < currentTime) delete tokens[token]
    }

    // Test if sources have timed out
    for (ID in source) {
      // console.log('source',ID,source[ID]['time'],streamTimeout,currentTime,source[ID]['time']
      //    + streamTimeout - currentTime);
      if (source[ID].time + streamTimeout < currentTime) {
        // notify clients of stale streams
        // streamID not defined  but used
        serverFunctions.stale.process(ID)

        // remove stream information from the relay
        delete streamRelay[ID]
        delete source[ID]
        channelLayouts.remove(ID)
      }
    }

    // Test if targets have timed out
    for (ID in target) {
      // console.log('target',ID,target[ID]['time'],streamTimeout,currentTime,target[ID]['time']
      //   +streamTimeout - currentTime);
      if (target[ID].time + streamTimeout < currentTime) {
        for (sID in streamRelay) {
          if (sID) {
            for (tID in streamRelay[sID]) {
              if (tID === ID) delete streamRelay[sID][tID]
            }
            // dont remove sources that are still available from the relay
            // (let the sources time out separately)
            // if (streamRelay[sID].length === 0) delete streamRelay[sID]
          }
        }
        delete target[ID]
      }
    }
    setTimeout(timeoutConnections, testTimeout)
  }
  timeoutConnections()

  // process.on('SIGINT', process.exit());
}

run()
