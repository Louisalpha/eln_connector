// macOS JavaScript for Automation, invoked by credential-store.mjs.
ObjC.import('Foundation');
ObjC.import('Security');

function run(argv) {
  const [mode, service] = argv;
  // Security exports CF references. NSDictionary needs their bridged objects.
  const object = ObjC.castRefToObject;
  const query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey(object($.kSecClassGenericPassword), object($.kSecClass));
  query.setObjectForKey($(service), object($.kSecAttrService));
  query.setObjectForKey($('InELNAssistant'), object($.kSecAttrAccount));
  const missing = -25300;
  function check(status) {
    if (status !== 0) throw new Error('Keychain OSStatus ' + status);
  }
  if (mode === 'has' || mode === 'load') {
    const result = Ref();
    query.setObjectForKey(object($.kCFBooleanTrue), mode === 'load' ? object($.kSecReturnData) : object($.kSecReturnAttributes));
    const status = $.SecItemCopyMatching(query, result);
    if (status === missing) return 'missing';
    check(status);
    return mode === 'load' ? ObjC.unwrap(object(result[0]).base64EncodedStringWithOptions(0)) : 'present';
  }
  if (mode === 'clear') {
    const status = $.SecItemDelete(query);
    if (status !== missing) check(status);
    return 'ok';
  }
  if (mode !== 'save') throw new Error('Unknown operation');
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const data = $.NSData.alloc.initWithBase64EncodedDataOptions(input, 0);
  const update = $.NSMutableDictionary.alloc.init;
  update.setObjectForKey(data, object($.kSecValueData));
  const item = query.mutableCopy;
  item.addEntriesFromDictionary(update);
  const status = $.SecItemAdd(item, null);
  if (status === -25299) check($.SecItemUpdate(query, update));
  else check(status);
  return 'ok';
}
