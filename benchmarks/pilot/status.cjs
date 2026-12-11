const send = globalThis.fetch
let used = false
globalThis.fetch = async (url, init) => {
  if (used || !/^https:\/\/generativelanguage\.googleapis\.com\/v1\/models\/gemini-[\w.-]+:generateContent$/.test(url)) throw Error('blocked')
  const body = JSON.parse(init.body)
  body.generationConfig.maxOutputTokens = 2048
  if (Buffer.byteLength(JSON.stringify(body)) > 24000) throw Error('input cap')
  used = true
  const res = await send(url, {...init, redirect:'error', body:JSON.stringify(body)})
  const data = await res.clone().json().catch(()=>({}))
  const u = data.usageMetadata || {}
  const reason = data.candidates?.[0]?.finishReason || data.error?.status
  console.error('metrics', JSON.stringify([res.status, u.promptTokenCount, u.candidatesTokenCount,
    u.thoughtsTokenCount, u.totalTokenCount, /^[A-Z_]+$/.test(reason) ? reason : null]))
  return res
}
