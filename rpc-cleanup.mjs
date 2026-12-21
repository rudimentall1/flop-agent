export async function disconnectApi(api, timeoutMs = 2_000) {
  if (!api?.disconnect) return;
  let timer;
  const disconnect = Promise.resolve().then(() => api.disconnect()).catch(() => {});
  await Promise.race([
    disconnect,
    new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
}
