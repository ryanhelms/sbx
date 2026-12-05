export class DiscoveryError extends Error {
  constructor(code, message, location) {
    super(message);
    this.code = code;
    this.location = location;
  }
}
