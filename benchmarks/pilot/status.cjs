const fetch = globalThis.fetch
globalThis.fetch = async (...args) => {
  const res = await fetch(...args)
  console.error('pilot-http=' + res.status)
  return res
}
