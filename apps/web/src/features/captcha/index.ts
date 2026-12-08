/**
 * The captcha of the public forms (ADR 0130): the field that draws the widget and the hook that
 * tells a form whether it may be sent.
 *
 * It is a slice of its own, not a part of `@entities/session`, for the weight of the first screen.
 * The slice index of `entities/session` is read by the entry (the provider of the session, the
 * login page), and a module re-exported from it is reachable from the entry even when nothing
 * there uses it: the bundler then keeps it in the entry's chunk. Only the lazy pages of
 * registration and of the mail links use the captcha, so here, reachable from them alone, it loads
 * with them. The hook reads `useAuth` and asks the key of `authApi.captcha`, both public entries of
 * the session.
 *
 * The two resets are for tests only: the key and the script promise live in modules and outlive
 * the unmounting of a tree, and a test cannot reach into the slice by a relative path past the
 * boundary lint.
 */
export { CaptchaField, __resetCaptchaScriptForTests } from './ui/CaptchaField';
export { useCaptcha, __resetCaptchaConfigForTests, type CaptchaState } from './model/useCaptcha';
