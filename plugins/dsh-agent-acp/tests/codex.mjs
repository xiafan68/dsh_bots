import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// Exercise the installed codex-acp and its actual app-server. Only the
// model endpoint is simulated. No credentials, project files or online model.
export async function localCodex(home, cwd, adapter) {
  const codexHome = join(home, 'isolated-codex')
  await mkdir(codexHome)
  const server = createServer(async (req, res) => {
    if (!req.url.endsWith('/responses') || req.method !== 'POST') {
      res.writeHead(404).end()
      return
    }
    for await (const _ of req) { /* drain the isolated test request */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const id = 'resp_' + randomUUID()
    const item = { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'in_progress', content: [] }
    const response = { id, object: 'response', model: 'gpt-5.4', created_at: Math.floor(Date.now()/1000), status: 'in_progress', output: [] }
    let sequence = 0
    const send = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: sequence++, ...fields }) + '\n\n')
    const position = { output_index: 0, item_id: item.id, content_index: 0 }
    send('response.created', { response })
    send('response.output_item.added', { output_index: 0, item })
    const part = { type: 'output_text', text: '', annotations: [] }
    send('response.content_part.added', { ...position, part })
    for (const delta of ['Codex ACP ', 'local response']) {
      send('response.output_text.delta', { ...position, delta })
      part.text += delta
      await new Promise(done => setTimeout(done, 250))
    }
    send('response.output_text.done', { ...position, text: part.text })
    send('response.content_part.done', { ...position, part })
    item.status = 'completed'
    item.content.push(part)
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { ...response, status: 'completed', output: [item] } })
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  const base = 'http://127.0.0.1:' + server.address().port + '/v1'
  await writeFile(join(codexHome, 'config.toml'), [
    'model_provider = "loopback"', 'sandbox_mode = "read-only"',
    'check_for_update_on_startup = false', '[analytics]', 'enabled = false',
    '[model_providers.loopback]', 'name = "Loopback"', 'base_url = "' + base + '"',
    'wire_api = "responses"', 'requires_openai_auth = false', 'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n'))
  return { cwd, file: process.execPath, args: [adapter], label: 'Codex ACP',
    env: { CODEX_HOME: codexHome, NO_BROWSER: '1', MODEL_PROVIDER: 'loopback', INITIAL_AGENT_MODE: 'read-only' } }
}
