module.exports = function (RED) {

    function McpIn(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        const mcpServer = RED.nodes.getNode(config.mcpServer);
        if (!mcpServer) {
            node.error('No MCP server configured');
            node.status({ fill: 'red', shape: 'ring', text: 'no MCP server' });
            return;
        }

        const toolName   = config.toolName;
        const timeoutSec = Number(config.timeout || 30);
        const topic      = config.topic || toolName;

        let schema;
        try {
            schema = config.inputSchema ? JSON.parse(config.inputSchema) : { type: 'object', properties: {} };
        } catch (e) {
            node.error('Invalid input schema JSON: ' + e.message);
            schema = { type: 'object', properties: {} };
        }

        // Per-tool access gate. Matched against the claim named on the MCP Server node, on top
        // of that server's own list — empty means this tool adds no restriction of its own.
        const requiredValue = (config.requiredValue || '').trim();

        // On unless switched off: arguments not matching the schema are refused before this flow
        // runs. Older nodes, saved without the field, get it on too.
        // What the tool does, when the node says: 'read' or 'write'. Older nodes say nothing.
        const readOnly = config.access === 'read' ? true : config.access === 'write' ? false : undefined;
        mcpServer.registerMCPTool(toolName, config.description, schema, timeoutSec, requiredValue, node.id,
            { validate: config.validateArgs !== false, readOnly, alwaysListed: config.alwaysListed === true });

        const exposeClaims = config.exposeClaims === true;

        node.listener = function ({ args, _mcpCallId, _mcpClaims, _mcpCaller }) {
            node.status({ fill: 'blue', shape: 'dot', text: 'called' });
            const msg = {
                payload    : args,
                _mcpCallId : _mcpCallId,
                topic      : topic
            };
            if (exposeClaims && _mcpClaims) msg.jwtClaims = _mcpClaims;
            // Who asks, when a flow-side caller names them (an agent: its conversation's caller).
            if (exposeClaims && _mcpCaller) msg.caller = _mcpCaller;
            node.send(msg);
            setTimeout(() => node.status({ fill: 'green', shape: 'dot', text: 'ready' }), 1000);
        };

        mcpServer.on('mcp_tool_' + toolName, node.listener);
        node.status({ fill: 'green', shape: 'dot', text: 'ready' });

        node.on('close', function () {
            mcpServer.unregisterMCPTool(toolName, node.id);
            mcpServer.removeListener('mcp_tool_' + toolName, node.listener);
        });
    }

    RED.nodes.registerType('ftb-mcp-in', McpIn);
};
