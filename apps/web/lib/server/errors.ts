/** A request the caller got wrong: 400 with this message. Anything else thrown in a route is a 500. */
export class BadRequest extends Error {
  override name = 'BadRequest';
}
