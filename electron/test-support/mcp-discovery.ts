// Inlined into the subprocess fixtures so they perform the same HTTP discovery as agy.
export const discoverStudioTools = `
  for (const method of ['initialize', 'tools/list']) {
    const response = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params: {} }),
    });
    const { result } = await response.json();
    if (method === 'tools/list' && !result?.tools?.length) throw new Error('Missing studio tools');
  }
`;
