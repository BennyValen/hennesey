// Clock skew for a worker process: shifts Date.now (and new Date()) by CHAOS_SKEW_MS.
// performance.now / timeOrigin are left alone: the harness records history with them.
const skew = Number(process.env.CHAOS_SKEW_MS ?? 0);
if (skew) {
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);
  class SkewedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(realNow() + skew);
      else super(...args);
    }
    static now() {
      return realNow() + skew;
    }
  }
  globalThis.Date = SkewedDate;
}
