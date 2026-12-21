// JavaScript for Automation, executed by /usr/bin/osascript on macOS.
// One process owns one input stream. Do not open files, contact applications
// or print bridge exceptions, which may contain input bytes or local paths.
ObjC.import('Foundation');
ObjC.import('stdlib');

function check(ok) {
  if (!ok) throw 12;
}

// ImageIO returns Core Foundation pointers on some JXA bridges and bridged
// Foundation objects on others. Only bridge toll-free dictionary/string types.
function object(value) {
  try { return ObjC.castRefToObject(value); }
  catch (_) { return value; }
}

function cropRect(w, h, edge, x, y) {
  const width = Math.min(w, edge);
  const height = Math.min(h, Math.floor(edge * 2 / 3));
  const left = Math.max(0, Math.min(w - width, Math.floor(w * x / 1000 - width / 2)));
  const top = Math.max(0, Math.min(h - height, Math.floor(h * y / 1000 - height / 2)));
  return $.NSMakeRect(left, top, width, height);
}

function thumbnail(source, edge) {
  const options = $.NSMutableDictionary.dictionary;
  options.setObjectForKey($(true), object($.kCGImageSourceCreateThumbnailFromImageAlways));
  options.setObjectForKey($(true), object($.kCGImageSourceCreateThumbnailWithTransform));
  options.setObjectForKey($(edge), object($.kCGImageSourceThumbnailMaxPixelSize));
  return $.CGImageSourceCreateThumbnailAtIndex(source, 0, options);
}

function encode(image, jpeg) {
  const data = $.NSMutableData.data;
  const type = $(jpeg ? 'public.jpeg' : 'public.png');
  const output = $.CGImageDestinationCreateWithData(data, type, 1, null);
  check(output);
  // Never add the source to the destination. Only pass the rendered bitmap.
  $.CGImageDestinationAddImage(output, image, null);
  check($.CGImageDestinationFinalize(output) && data.length > 0);
  return data;
}

function render(data, args) {
  check(data.length >= 12 && data.length <= 20 * 1024 * 1024);
  const detail = args.length === 3;
  check(args.length === 1 || (detail && args.slice(1).every(n => /^(?:0|[1-9][0-9]{0,2}|1000)$/.test(n))));
  ObjC.import('ImageIO');
  ObjC.import('CoreGraphics');
  const source = $.CGImageSourceCreateWithData(data, null);
  check(source && $.CGImageSourceGetCount(source) === 1);
  const type = ObjC.unwrap(object($.CGImageSourceGetType(source)));
  check(['public.jpeg', 'public.png', 'org.webmproject.webp', 'public.webp'].includes(type));
  const props = object($.CGImageSourceCopyPropertiesAtIndex(source, 0, null));
  const width = Number(ObjC.unwrap(props.objectForKey(object($.kCGImagePropertyPixelWidth))));
  const height = Number(ObjC.unwrap(props.objectForKey(object($.kCGImagePropertyPixelHeight))));
  check(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width * height <= 64000000);
  const longest = Math.max(width, height);
  const edges = detail ? [1536, 1280, 1024, 768] : [2560, 1920, 1440, 1024];
  // Both views use the pixels after EXIF rotation/mirroring. A detail must
  // start at original resolution, even when the overview was downsampled.
  const full = detail && thumbnail(source, longest);
  for (const edge of edges) {
    let image = detail ? full : thumbnail(source, Math.min(longest, edge));
    // This is always a single, static image. ImageIO can still report the
    // final frame as incomplete through its per-frame status API.
    check(image && $.CGImageSourceGetStatus(source) === 0);
    const w = $.CGImageGetWidth(image), h = $.CGImageGetHeight(image);
    check(w > 0 && h > 0);
    if (detail) {
      check((w === width && h === height) || (w === height && h === width));
      const rect = cropRect(w, h, edge, Number(args[1]), Number(args[2]));
      image = $.CGImageCreateWithImageInRect(image, rect);
      check(image && $.CGImageGetWidth(image) === rect.size.width && $.CGImageGetHeight(image) === rect.size.height);
    } else check(Math.max(w, h) <= Math.min(longest, edge));
    const output = encode(image, !detail && type === 'public.jpeg');
    if (output.length <= 2800 * 1024) return output;
  }
  throw 12;
}

function languages(request) {
  // Supported languages depend on the OS and the active request revision.
  let list;
  try { list = request.supportedRecognitionLanguagesAndReturnError(Ref()); }
  catch (_) {
    try {
      list = $.VNRecognizeTextRequest.supportedRecognitionLanguagesForTextRecognitionLevelRevisionError(
        request.recognitionLevel, request.revision, Ref());
    } catch (_) { return []; }
  }
  const supported = ObjC.deepUnwrap(list);
  return ['zh-Hans', 'zh-Hant', 'en-US'].filter(code => Array.isArray(supported) && supported.includes(code));
}

function recognize(data) {
  check(data.length > 0 && data.length <= 24 * 1024 * 1024);
  try { ObjC.import('Vision'); } catch (_) { throw 11; }
  const frames = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSASCIIStringEncoding)).split('\n');
  check(frames.pop() === '' && frames.length > 0 && frames.length <= 6);
  let selected, chars = 0, out = '';
  for (const frame of frames) {
    check(frame.length > 0 && frame.length <= 7 * 1024 * 1024);
    const bytes = $.NSData.alloc.initWithBase64EncodedStringOptions($(frame), 0);
    check(bytes.length > 0);
    let request;
    try { request = $.VNRecognizeTextRequest.alloc.init; } catch (_) { throw 11; }
    // Accurate recognition is Vision's default. Keep identifiers, units and
    // numbers as recognized rather than having a language model correct them.
    request.usesLanguageCorrection = false;
    if (!selected) selected = languages(request);
    if (selected.length) request.recognitionLanguages = $(selected.map(code => $(code)));
    const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(bytes, $({}));
    check(handler.performRequestsError($([request]), Ref()));
    const results = request.results;
    const lines = [];
    for (let i = 0; i < results.count; i++) {
      const candidates = results.objectAtIndex(i).topCandidates(1);
      if (!candidates.count) continue;
      const text = ObjC.unwrap(candidates.objectAtIndex(0).string).replace(/\r\n?/g, '\n');
      if (text) lines.push(text);
    }
    const page = lines.join('\n');
    if (page) chars += page.length + (chars ? 2 : 0);
    if (chars > 50000) throw 13;
    const utf8 = $(page).dataUsingEncoding($.NSUTF8StringEncoding);
    out += 'P' + ObjC.unwrap(utf8.base64EncodedStringWithOptions(0)) + '\n';
  }
  return $(out).dataUsingEncoding($.NSASCIIStringEncoding);
}

function run(args) {
  try {
    if (args.length === 1 && args[0] === 'languages') {
      ObjC.import('Vision');
      const supported = languages($.VNRecognizeTextRequest.alloc.init);
      $.NSFileHandle.fileHandleWithStandardOutput.writeData(
        $(supported.join(',')).dataUsingEncoding($.NSASCIIStringEncoding));
      $.exit(0);
      return;
    }
    const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    check(args[0] === 'image' || (args[0] === 'ocr' && args.length === 1));
    const output = args[0] === 'image' ? render(input, args) : recognize(input);
    $.NSFileHandle.fileHandleWithStandardOutput.writeData(output);
  } catch (error) {
    $.exit(error === 11 || error === 13 ? error : 12);
    return;
  }
  $.exit(0);
}
