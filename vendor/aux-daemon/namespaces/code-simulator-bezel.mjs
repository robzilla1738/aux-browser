// Render the local Xcode device type's own DeviceKit chrome. Both the device
// profile and every PDF stay with the Xcode installation that supplied them.
export function buttonOrigin(button, body, size) {
  const {anchor, align, offsets} = button;
  const horizontal = anchor === 'top' || anchor === 'bottom';
  if (!offsets?.normal || (!horizontal && anchor !== 'left' && anchor !== 'right')) return null;
  const space = horizontal ? body.width - size.width : body.height - size.height;
  const along = align === 'trailing' ? space : align === 'center' ? space / 2 : 0;
  const x = horizontal ? along : anchor === 'left' ? -size.width : body.width;
  const y = horizontal ? (anchor === 'top' ? -size.height : body.height) : along;
  return {x: body.x + x + offsets.normal.x, y: body.y + y + offsets.normal.y};
}

const renderer = String.raw`
ObjC.import('AppKit');
const buttonOrigin = ${buttonOrigin.toString()};
function run(argv) {
  const resources = argv[0] + '/Contents/Resources/';
  const plist = file => ObjC.deepUnwrap($.NSDictionary.dictionaryWithContentsOfFile(resources + file + '.plist'));
  const profile = plist('profile');
  const display = plist('capabilities').capabilities.displays.find(d => d.deviceName === 'primary' && d.displayType === 'integrated');
  if (!display || !(display.scale > 0)) return 'null';
  const identifier = display.chromeIdentifier || profile.chromeIdentifier;
  const match = /^com\.apple\.dt\.devicekit\.chrome\.([A-Za-z0-9-]+)$/.exec(identifier);
  if (!match) return 'null';
  const chrome = '/Library/Developer/DeviceKit/Chrome/' + match[1] + '.devicechrome/Contents/Resources/';
  const spec = JSON.parse(ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(chrome + 'chrome.json', $.NSUTF8StringEncoding, null)));
  if (spec.identifier !== identifier) return 'null';
  const images = spec.images, sizing = images.sizing;
  const pad = images.devicePadding || {left: images.padding.width, right: images.padding.width, top: images.padding.height, bottom: images.padding.height};
  const sw = display.width / display.scale, sh = display.height / display.scale;
  if (!(sw > 0 && sh > 0 && sw <= 2500 && sh <= 2500)) return 'null';
  const bw = sw + sizing.leftWidth + sizing.rightWidth, bh = sh + sizing.topHeight + sizing.bottomHeight;
  const w = bw + pad.left + pad.right, h = bh + pad.top + pad.bottom;
  const screen = {x: pad.left + sizing.leftWidth, y: pad.top + sizing.topHeight, width: sw, height: sh};
  const rect = (x, y, width, height) => $.NSMakeRect(x, h - y - height, width, height);
  const load = (dir,name) => {
    if (!name || !/^[\w .-]+$/.test(name) || name.includes('..')) return null;
    const image = $.NSImage.alloc.initWithContentsOfFile(dir + name + '.pdf');
    return image.isNil() ? null : image;
  };
  const parts = {};
  for (const key of ['topLeft','top','topRight','right','bottomRight','bottom','bottomLeft','left']) {
    parts[key] = load(chrome, images[key]);
    if (!parts[key]) return 'null';
  }
  const body = $.NSImage.alloc.initWithSize($.NSMakeSize(w,h));
  const draw = (img,x,y,width,height,mode) => img.drawInRectFromRectOperationFraction(rect(x,y,width,height),$.NSZeroRect,mode === undefined ? $.NSCompositingOperationSourceOver : mode,1);
  const left=pad.left, right=left+bw, top=pad.top, bottom=top+bh;
  body.lockFocus;
  const bounds = {x:left,y:top,width:bw,height:bh};
  function drawButtons(onTop) {
    for (const button of spec.inputs || []) {
      if (Boolean(button.onTop) !== onTop) continue;
      const image = load(chrome,button.image);
      if (!image) continue;
      const point = buttonOrigin(button,bounds,image.size);
      if (point) draw(image,point.x,point.y,image.size.width,image.size.height);
    }
  }
  drawButtons(false);
  const radius=spec.paths && spec.paths.simpleOutsideBorder;
  $.NSColor.blackColor.setFill;
  $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius(rect(left,top,bw,bh),radius ? radius.cornerRadiusX : 0,radius ? radius.cornerRadiusY : 0).fill;
  const tl=parts.topLeft.size,tr=parts.topRight.size,bl=parts.bottomLeft.size,br=parts.bottomRight.size;
  draw(parts.topLeft,left,top,tl.width,tl.height);
  draw(parts.top,left+tl.width,top,bw-tl.width-tr.width,parts.top.size.height);
  draw(parts.topRight,right-tr.width,top,tr.width,tr.height);
  draw(parts.right,right-parts.right.size.width,top+tr.height,parts.right.size.width,bh-tr.height-br.height);
  draw(parts.bottomRight,right-br.width,bottom-br.height,br.width,br.height);
  draw(parts.bottom,left+bl.width,bottom-parts.bottom.size.height,bw-bl.width-br.width,parts.bottom.size.height);
  draw(parts.bottomLeft,left,bottom-bl.height,bl.width,bl.height);
  draw(parts.left,left,top+tl.height,parts.left.size.width,bh-tl.height-bl.height);
  const mask = load(resources,display.framebufferMaskIdentifier || profile.framebufferMask);
  if (mask) draw(mask,screen.x,screen.y,sw,sh,$.NSCompositingOperationDestinationOut);
  else $.NSRectFillUsingOperation(rect(screen.x,screen.y,sw,sh),$.NSCompositingOperationClear);
  const sensor = load(resources,profile.sensorBarImage);
  if (sensor) draw(sensor,screen.x+(sw-sensor.size.width)/2,screen.y,sensor.size.width,sensor.size.height);
  drawButtons(true);
  body.unlockFocus;
  const png = image => ObjC.unwrap($.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation)
    .representationUsingTypeProperties($.NSBitmapImageFileTypePNG,$.NSDictionary.dictionary).base64EncodedStringWithOptions(0));
  const result = {width:w,height:h,screen,image:png(body)};
  // Rendering the screenshot behind a transparent shell also requires clipping
  // its exterior corners. DeviceKit supplies this alpha mask per display.
  if (mask) {
    const aperture = $.NSImage.alloc.initWithSize($.NSMakeSize(sw,sh));
    aperture.lockFocus;
    mask.drawInRectFromRectOperationFraction($.NSMakeRect(0,0,sw,sh),$.NSZeroRect,$.NSCompositingOperationCopy,1);
    aperture.unlockFocus;
    result.screenMask = png(aperture);
  }
  return JSON.stringify(result);
}`;

export function deviceBezels(run) {
  const models = new Map();
  return async bundlePath => {
    if (!bundlePath || !bundlePath.endsWith('.simdevicetype') || !bundlePath.startsWith('/')) return null;
    if (!models.has(bundlePath)) {
      const rendered = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', renderer, bundlePath], {timeout: 10_000})
        .then(({code,stdout}) => code === 0 ? JSON.parse(stdout) : null);
      models.set(bundlePath, rendered);
      if (models.size > 16) models.delete(models.keys().next().value);
      rendered.catch(() => models.delete(bundlePath));
    }
    return models.get(bundlePath);
  };
}
