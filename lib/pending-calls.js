'use strict';
// Which MCP Server node a tool call in flight belongs to, by its _mcpCallId (4.0.0). The id is
// 16 random bytes, so it names one call in this Node-RED whatever server it came in through, and
// MCP Out finds the call from the message alone: no server to choose, and no answer lost because
// the node was set to another server than the MCP In that started the call.
// One map for the package: every node file requires this same module.

const owners = new Map();

module.exports = {
    add(callId, server) { owners.set(callId, server); },
    remove(callId) { owners.delete(callId); },
    // The server holding the call, or undefined for a call that is done, timed out or unknown.
    serverOf(callId) { return callId ? owners.get(String(callId)) : undefined; }
};
