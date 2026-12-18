import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { tools } from './contracts.js'

// Delegate to the running local control plane. A second process must never own the scheduler.
const server = new McpServer({ name: 'muse-fleet', version: '1.0.0' })
for (const [name, tool] of Object.entries(tools)) {
  server.registerTool(
    name,
    { description: tool.description, inputSchema: tool.schema.shape },
    async (args: unknown) => {
      try {
        const response = await fetch(
          'http://127.0.0.1:' + Number(process.env.MUSE_PORT ?? 4317) + '/api/tools/' + name,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(args),
            redirect: 'error',
          },
        )
        return {
          isError: !response.ok,
          content: [{ type: 'text' as const, text: await response.text() }],
        }
      } catch {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: '无法连接本机控制面，请先启动 Muse 服务。' }],
        }
      }
    },
  )
}
await server.connect(new StdioServerTransport())
