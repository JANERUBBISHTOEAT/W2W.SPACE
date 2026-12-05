// The router's request-body stream destroys IncomingMessage's socket on cancel,
// which can discard an error response. Stop that socket after the response flushes.
// Some router responses omit action headers, including Connection: close.
export function closeRejectedUpload(request, response, next) {
  response.once("finish", () => {
    if (response.statusCode === 413 && !request.complete) request.socket.destroySoon();
  });
  next();
}
