// Text files the main bundle imports as strings (Vite's `?raw`): the coding agent's workflow,
// engine/examples/coding_agent.ael (./workspace/agent.ts).
declare module '*.ael?raw' {
  const text: string;
  export default text;
}
