/**
 * Is a punch selfie a blank (black) frame?
 *
 * A phone or browser camera that has not started yet hands the page an
 * all-black picture, and the punch used to be accepted with it: in December
 * 2026, 22 of Fuerte Developers' 252 punch photos were pure black (every pixel
 * 0), from app and browser alike. A black photo proves nothing about who
 * punched, which is the only reason a selfie is asked for.
 *
 * The app now waits for the camera and refuses a blank picture itself, but
 * phones on older app versions do not, and anyone can post to the API, so the
 * server checks too.
 *
 * "Blank" means almost no pixel is brighter than near-black. A dark but real
 * photo still has a lit face, a window or a ceiling light, and passes: the
 * December sample had a dim photo with mean brightness 7 that is plainly a
 * person, and it is accepted. Only JPEG is decoded (what the app sends); any
 * other format, or a picture that cannot be decoded, is let through rather
 * than refusing a punch on a guess.
 */
const jpeg = require('jpeg-js');

const BRIGHT_LEVEL = 16;        // luminance 0..255 above which a pixel counts as "lit"
const MIN_LIT_SHARE = 0.01;     // fewer than 1% lit pixels = blank
const MAX_SAMPLES = 20000;      // pixels read; enough for a 480px selfie
const MAX_MEGAPIXELS = 1;        // larger pictures are not decoded (see litShare)

function decodeDataUrl(dataUrl) {
    const m = /^data:image\/(jpeg|jpg);base64,(.+)$/i.exec(String(dataUrl || ''));
    if (!m) return null;
    return Buffer.from(m[2], 'base64');
}

/** Share of sampled pixels brighter than BRIGHT_LEVEL, or null when not checkable. */
function litShare(buffer) {
    let img;
    try {
        // The app sends at most 480 px. Anything over 1 megapixel is not read at
        // all (and let through): decoding is pure JavaScript, and a 12 MP photo
        // would hold up every other request for a second or more.
        img = jpeg.decode(buffer, { useTArray: true, maxResolutionInMP: MAX_MEGAPIXELS, maxMemoryUsageInMB: 64 });
    } catch (_) {
        return null;
    }
    const { width, height, data } = img;
    const total = width * height;
    if (!total) return null;
    const step = Math.max(1, Math.floor(total / MAX_SAMPLES));
    let lit = 0;
    let seen = 0;
    for (let p = 0; p < total; p += step) {
        const i = p * 4;
        const y = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        if (y > BRIGHT_LEVEL) lit++;
        seen++;
    }
    return lit / seen;
}

/** true only when the photo is a JPEG we could read and it is blank. */
function isBlankPhoto(dataUrlOrBuffer) {
    const buf = Buffer.isBuffer(dataUrlOrBuffer) ? dataUrlOrBuffer : decodeDataUrl(dataUrlOrBuffer);
    if (!buf) return false;
    const share = litShare(buf);
    return share !== null && share < MIN_LIT_SHARE;
}

module.exports = { isBlankPhoto, litShare, BRIGHT_LEVEL, MIN_LIT_SHARE };
