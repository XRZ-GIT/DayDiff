/// <reference types="vite/client" />

// docs/kb/dist/kb.json 在工作区另一侧，以 ?url 形式登记为次包资源（哈希名 + 惰性 fetch）
declare module '*?url' {
  const src: string;
  export default src;
}
