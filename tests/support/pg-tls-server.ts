// A stand-in for a Postgres server that speaks the TLS part of the protocol: read the 8-byte
// SSLRequest, answer "S" (or "N"), then run TLS with the given certificate. It records what it
// saw, so a test can prove that a client that refused the certificate never sent a startup
// message. With `upstream`, the decrypted stream is piped to a real (plain) Postgres.

import net from 'node:net'
import tls from 'node:tls'

export type PgTlsServer = {
  port: number
  /** TLS handshakes that completed on the server side. */
  secure: () => number
  /** Times any byte arrived after the TLS handshake (or after an "N"): a startup message. */
  startupMessages: () => number
  /** Times the SSLRequest was received. */
  sslRequests: () => number
  close: () => Promise<void>
}

export async function startPgTlsServer(opts: { key: string; cert: string; answer?: 'S' | 'N'; upstream?: { host: string; port: number } }): Promise<PgTlsServer> {
  let secure = 0
  let startup = 0
  let requests = 0
  const sockets = new Set<net.Socket>()
  let closing = false
  const server = net.createServer((raw) => {
    if (closing) return void raw.destroy()
    sockets.add(raw)
    raw.on('close', () => sockets.delete(raw))
    raw.on('error', () => {})
    raw.once('data', (first) => {
      if (first.length >= 8 && first.readUInt32BE(4) === 80877103) requests++
      const answer = opts.answer ?? 'S'
      raw.write(answer)
      if (answer === 'N') {
        raw.on('data', () => startup++)
        return
      }
      const tlsSocket = new tls.TLSSocket(raw, { isServer: true, key: opts.key, cert: opts.cert })
      tlsSocket.on('error', () => {})
      tlsSocket.on('secure', () => secure++)
      const rest = first.subarray(8)
      if (rest.length > 0) startup++
      if (opts.upstream) {
        const up = net.connect(opts.upstream)
        up.on('error', () => tlsSocket.destroy())
        tlsSocket.on('close', () => up.destroy())
        tlsSocket.on('data', (d) => {
          startup++
          up.write(d)
        })
        up.on('data', (d) => tlsSocket.write(d))
      } else {
        // No database behind it: a startup message is counted and the connection is closed.
        tlsSocket.on('data', () => {
          startup++
          tlsSocket.destroy()
        })
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    secure: () => secure,
    startupMessages: () => startup,
    sslRequests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        // A client may still retry while we close: later connections are destroyed on arrival, and
        // the wait is bounded so a straggler can never hang a test run.
        closing = true
        for (const s of sockets) s.destroy()
        const bound = setTimeout(resolve, 2000)
        server.close(() => {
          clearTimeout(bound)
          resolve()
        })
      }),
  }
}
