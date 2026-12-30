'use strict';
// MCP Out: answers the tool call a message belongs to, or tells its client how the call is going.
// The call is found by msg._mcpCallId alone (lib/pending-calls, 4.0.0), whatever MCP Server it came
// in through, so one MCP Out serves every MCP In and the node has no server to choose. A node saved
// with one (before 4.0.0) keeps it in its config, unused.
//   Send "answer"  — the tool's result; the call is done. A message without _mcpCallId is passed
//                    over quietly and counted (4.0.2): it belongs to another way out — a dispatcher
//                    that owns the question (node-red-contrib-agents 0.21.0), a chat channel.
//   Send "error"   — the tool failed, and why (4.4.0): the call is done, with isError. Made for a Catch
//                    node, whose message has the reason in msg.error beside whatever payload the flow
//                    had got to; without msg.error the payload is the reason. Otherwise as "answer".
//   Send "status"  — a line as notifications/progress, before the answer (3.6.0's MCP Progress).
//                    Dropped quietly without _mcpCallId, for a call already answered, or for a
//                    client that did not ask, so the node can sit on a path MCP is one source of.

const pendingCalls = require('../lib/pending-calls');

const textOf = v => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : JSON.stringify(v));

// Why the tool failed: the message only, never the source or the stack a Catch message also carries.
function reasonOf(msg) {
    const e = msg.error;
    return textOf(e && typeof e === 'object' && e.message !== undefined ? e.message : e)
        || textOf(msg.payload) || 'The tool failed without saying why.';
}

module.exports = function (RED) {

    function McpOut(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const status = config.send === 'status';
        const failure = config.send === 'error';
        let sent = 0;
        let passed = 0;
        let timer = null;
        const idle = () => node.status(status ? {} : { fill: 'grey', shape: 'ring', text: 'idle' });
        const later = (ms, fn) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
        idle();

        function answer(msg) {
            const callId = msg._mcpCallId;
            if (!callId) {
                passed += 1;
                node.status({ fill: 'grey', shape: 'ring', text: passed + ' without _mcpCallId, passed over' });
                return;
            }
            const server = pendingCalls.serverOf(callId);
            if (!server) {
                // Timed out, cancelled by the client, or answered already: nothing waits for it.
                node.status({ fill: 'yellow', shape: 'ring', text: 'no call waiting' });
                later(3000, idle);
                return;
            }
            if (failure) {
                server.failMCPCall(callId, reasonOf(msg));
                node.status({ fill: 'red', shape: 'dot', text: 'error sent' });
                later(3000, idle);
                return;
            }
            const payload = msg.payload;
            const isEmpty = payload === null || payload === undefined ||
                (Array.isArray(payload) && payload.length === 0) ||
                payload === '';
            let content;
            if (isEmpty) {
                content = msg.emptyMessage || config.emptyMessage || 'No results found.';
            } else {
                content = Array.isArray(payload)
                    ? payload
                    : (typeof payload === 'string' ? payload : JSON.stringify(payload));
            }
            server.resolveMCPCall(callId, content);
            node.status({ fill: 'green', shape: 'dot', text: 'responded' });
            later(1000, idle);
        }

        function progress(msg) {
            const callId = msg._mcpCallId;
            const text = typeof msg.payload === 'string' ? msg.payload.trim()
                : msg.payload === undefined || msg.payload === null ? '' : JSON.stringify(msg.payload);
            const server = text ? pendingCalls.serverOf(callId) : undefined;
            if (server && typeof server.progressMCPCall === 'function' && server.progressMCPCall(callId, text)) {
                sent += 1;
                node.status({ fill: 'blue', shape: 'dot', text: 'sent ' + sent });
                later(5000, () => { sent = 0; idle(); });
            }
        }

        node.on('input', function (msg, send, done) {
            if (status) progress(msg); else answer(msg);
            if (done) done();
        });

        node.on('close', function () { clearTimeout(timer); });
    }

    RED.nodes.registerType('ftb-mcp-out', McpOut);
};
