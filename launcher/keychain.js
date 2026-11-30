// macOS JavaScript for Automation, invoked by credential-store.mjs.
ObjC.import('Foundation');
ObjC.import('Security');

function run(argv) {
  const [mode, service] = argv;
  const query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey($.kSecClassGenericPassword, $.kSecClass);
  query.setObjectForKey($(service), $.kSecAttrService);
  query.setObjectForKey($('InELNAssistant'), $.kSecAttrAccount);
  const missing = -25300;
  function check(status) {
    if (status !== 0) throw new Error('Keychain OSStatus ' + status);
  }
  if (mode === 'has' || mode === 'load') {
    const result = Ref();
    query.setObjectForKey($.kCFBooleanTrue, mode === 'load' ? $.kSecReturnData : $.kSecReturnAttributes);
    const status = $.SecItemCopyMatching(query, result);
    if (status === missing) return 'missing';
    check(status);
    return mode === 'load' ? ObjC.unwrap(result[0].base64EncodedStringWithOptions(0)) : 'present';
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
  update.setObjectForKey(data, $.kSecValueData);
  const item = query.mutableCopy;
  item.addEntriesFromDictionary(update);
  const status = $.SecItemAdd(item, null);
  if (status === -25299) check($.SecItemUpdate(query, update));
  else check(status);
  return 'ok';
}
