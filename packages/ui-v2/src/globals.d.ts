declare module '*.yaml?raw' {
  const content: string;
  export default content;
}

declare module 'virtual:ruleloom-demo-runtime' {
  const source: string;
  export default source;
}
