#import <AppKit/AppKit.h>
#import <Security/SecCode.h>
#import <Security/Security.h>

#include <napi.h>

#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include <memory>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#ifdef OVERLOOK_NATIVE_DRAG_PROBE
#include "drag_initiation_probe.h"
#endif

namespace {

std::atomic<bool> environmentAlive{true};
std::unique_ptr<Napi::AsyncContext> callbackContext;

struct Callbacks {
  Napi::FunctionReference request;
  Napi::FunctionReference ended;
  Napi::FunctionReference mayBegin;
  Napi::FunctionReference began;

  ~Callbacks() {
    if (!environmentAlive.load(std::memory_order_acquire)) {
      request.SuppressDestruct();
      ended.SuppressDestruct();
      mayBegin.SuppressDestruct();
      began.SuppressDestruct();
    }
  }
};

struct PendingCompletion {
  void (^handler)(NSError*);
  std::shared_ptr<Callbacks> callbacks;
};

std::unordered_map<std::string, PendingCompletion> pending;

NSString* String(const std::string& value) {
  return [[NSString alloc] initWithBytes:value.data() length:value.size() encoding:NSUTF8StringEncoding];
}

void TraceSession(const char* phase, NSUInteger operation = 0) {
#ifdef OVERLOOK_NATIVE_DRAG_PROBE
  std::fprintf(stdout, "overlook-photo-drag:{\"phase\":\"%s\",\"operation\":%lu}\n",
               phase, static_cast<unsigned long>(operation));
  std::fflush(stdout);
#endif
}

std::string Utf8(NSString* value) {
  if (value == nil) return {};
  const char* bytes = value.UTF8String;
  return bytes == nullptr ? std::string{} : std::string(bytes);
}

NSError* DragError() {
  return [NSError errorWithDomain:@"com.zts1.overlook.native-drag" code:1 userInfo:nil];
}

bool HasTrustedSignature(const std::string& expectedBundleId) {
  @autoreleasepool {
    NSString* expected = String(expectedBundleId);
    NSString* bundleId = NSBundle.mainBundle.bundleIdentifier;
    if (expected == nil || bundleId == nil || ![bundleId isEqualToString:expected]) return false;
    SecCodeRef code = nullptr;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &code) != errSecSuccess || code == nullptr) return false;
    const OSStatus valid = SecCodeCheckValidity(code, kSecCSStrictValidate, nullptr);
    if (valid != errSecSuccess) {
      CFRelease(code);
      return false;
    }
    CFDictionaryRef information = nullptr;
    const OSStatus copied = SecCodeCopySigningInformation(code, kSecCSSigningInformation, &information);
    CFRelease(code);
    if (copied != errSecSuccess || information == nullptr) return false;
    const auto* identifier = static_cast<CFStringRef>(CFDictionaryGetValue(information, kSecCodeInfoIdentifier));
    const auto* flagsValue = static_cast<CFNumberRef>(CFDictionaryGetValue(information, kSecCodeInfoFlags));
    std::uint32_t flags = 0;
    if (flagsValue != nullptr) CFNumberGetValue(flagsValue, kCFNumberSInt32Type, &flags);
    const bool trusted = identifier != nullptr && CFGetTypeID(identifier) == CFStringGetTypeID() &&
                         CFStringCompare(identifier, (__bridge CFStringRef)expected, 0) == kCFCompareEqualTo &&
                         (flags & kSecCodeSignatureAdhoc) == 0;
    CFRelease(information);
    return trusted;
  }
}

Napi::Value CallSafely(const Napi::FunctionReference& callback, std::initializer_list<napi_value> arguments) {
  auto result = callback.Call(arguments);
  Napi::Env env = callback.Env();
  if (env.IsExceptionPending()) {
    env.GetAndClearPendingException();
    TraceSession("callback-error");
    return Napi::Value();
  }
  return result;
}

bool CallRequest(const std::shared_ptr<Callbacks>& callbacks, NSString* requestId, NSString* token, NSString* path) {
  if (!environmentAlive.load(std::memory_order_acquire)) return false;
  Napi::Env env = callbacks->request.Env();
  Napi::HandleScope scope(env);
  Napi::CallbackScope callbackScope(env, *callbackContext);
  Napi::Value result = CallSafely(callbacks->request,
      {Napi::String::New(env, Utf8(requestId)), Napi::String::New(env, Utf8(token)), Napi::String::New(env, Utf8(path))});
  return !result.IsEmpty();
}

void CallEnded(const std::shared_ptr<Callbacks>& callbacks, bool acceptedInsideWindow) {
  if (!environmentAlive.load(std::memory_order_acquire)) return;
  Napi::Env env = callbacks->ended.Env();
  Napi::HandleScope scope(env);
  Napi::CallbackScope callbackScope(env, *callbackContext);
  CallSafely(callbacks->ended, {Napi::Boolean::New(env, acceptedInsideWindow)});
}

}  // namespace

@interface OverlookPromiseProvider : NSFilePromiseProvider
@property(nonatomic, copy) NSData* chromiumCustomData;
@end

@implementation OverlookPromiseProvider
- (NSArray<NSPasteboardType>*)writableTypesForPasteboard:(NSPasteboard*)pasteboard {
  NSArray<NSPasteboardType>* inherited = [super writableTypesForPasteboard:pasteboard];
  return [inherited arrayByAddingObject:@"org.chromium.web-custom-data"];
}

- (id)pasteboardPropertyListForType:(NSPasteboardType)type {
  if ([type isEqualToString:@"org.chromium.web-custom-data"]) return self.chromiumCustomData;
  return [super pasteboardPropertyListForType:type];
}
@end

@interface OverlookPromiseDelegate : NSObject <NSFilePromiseProviderDelegate> {
 @private
  std::shared_ptr<Callbacks> callbacks_;
}
@property(nonatomic, copy) NSString* token;
@property(nonatomic, copy) NSString* fileName;
- (instancetype)initWithCallbacks:(std::shared_ptr<Callbacks>)callbacks;
@end

@implementation OverlookPromiseDelegate
- (instancetype)initWithCallbacks:(std::shared_ptr<Callbacks>)callbacks {
  self = [super init];
  if (self != nil) callbacks_ = std::move(callbacks);
  return self;
}

- (NSString*)filePromiseProvider:(NSFilePromiseProvider*)filePromiseProvider fileNameForType:(NSString*)fileType {
  return self.fileName;
}

- (NSOperationQueue*)operationQueueForFilePromiseProvider:(NSFilePromiseProvider*)filePromiseProvider {
  return NSOperationQueue.mainQueue;
}

- (void)filePromiseProvider:(NSFilePromiseProvider*)filePromiseProvider
         writePromiseToURL:(NSURL*)url
         completionHandler:(void (^)(NSError* _Nullable))completionHandler {
  if (url == nil || !url.isFileURL || !environmentAlive.load(std::memory_order_acquire)) {
    completionHandler(DragError());
    return;
  }
  NSString* requestId = NSUUID.UUID.UUIDString;
  TraceSession("promise-requested");
  pending.emplace(Utf8(requestId), PendingCompletion{[completionHandler copy], callbacks_});
  if (!CallRequest(callbacks_, requestId, self.token, url.path) && pending.erase(Utf8(requestId)) != 0) {
    completionHandler(DragError());
  }
}
@end

@interface OverlookDragSource : NSObject <NSDraggingSource> {
 @private
  std::shared_ptr<Callbacks> callbacks_;
}
@property(nonatomic, strong) NSDraggingSession* session;
@property(nonatomic, strong) NSArray<OverlookPromiseDelegate*>* promiseDelegates;
@property(nonatomic, strong) NSArray<NSDraggingItem*>* items;
@property(nonatomic, weak) NSView* view;
- (instancetype)initWithCallbacks:(std::shared_ptr<Callbacks>)callbacks;
- (BOOL)beginWithMouseDown:(NSEvent*)event;
@end

static NSMutableArray<OverlookDragSource*>* activeSources;

@implementation OverlookDragSource
- (instancetype)initWithCallbacks:(std::shared_ptr<Callbacks>)callbacks {
  self = [super init];
  if (self != nil) callbacks_ = std::move(callbacks);
  return self;
}

- (NSDragOperation)draggingSession:(NSDraggingSession*)session
    sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
  return NSDragOperationCopy;
}

- (BOOL)ignoreModifierKeysForDraggingSession:(NSDraggingSession*)session {
  return YES;
}

- (BOOL)beginWithMouseDown:(NSEvent*)event {
  if (!environmentAlive.load(std::memory_order_acquire)) return NO;
  Napi::Env env = callbacks_->mayBegin.Env();
  Napi::HandleScope scope(env);
  Napi::CallbackScope callbackScope(env, *callbackContext);
  Napi::Value allowed = CallSafely(callbacks_->mayBegin, {});
  if (allowed.IsEmpty() || !allowed.IsBoolean() || !allowed.As<Napi::Boolean>().Value()) return NO;
  NSView* view = self.view;
  if (view == nil || view.window != event.window || !view.window.isKeyWindow) return NO;
  if (activeSources == nil) activeSources = [[NSMutableArray alloc] init];
  [activeSources addObject:self];
  @try {
    self.session = [view beginDraggingSessionWithItems:self.items event:event source:self];
  } @catch (NSException* exception) {
    [activeSources removeObject:self];
    TraceSession("start-exception");
    return NO;
  }
  self.items = nil;
  if (self.session == nil) {
    [activeSources removeObject:self];
    return NO;
  }
  return YES;
}

- (void)draggingSession:(NSDraggingSession*)session willBeginAtPoint:(NSPoint)screenPoint {
  TraceSession("session-began");
  if (!environmentAlive.load(std::memory_order_acquire)) return;
  Napi::Env env = callbacks_->began.Env();
  Napi::HandleScope scope(env);
  Napi::CallbackScope callbackScope(env, *callbackContext);
  CallSafely(callbacks_->began, {});
}

- (void)draggingSession:(NSDraggingSession*)session
             endedAtPoint:(NSPoint)screenPoint
                operation:(NSDragOperation)operation {
  TraceSession("session-ended", operation);
  NSWindow* window = self.view.window;
  CallEnded(callbacks_, operation == NSDragOperationCopy && window != nil && NSPointInRect(screenPoint, window.frame));
  self.session = nil;
  self.promiseDelegates = nil;
  [activeSources removeObject:self];
}
@end

namespace {

id mouseMonitor;
NSString* trustedBundle;
NSEvent* pointerDown;
OverlookDragSource* preparedSource;
bool claimedPress = false;

void ClearGesture() {
  pointerDown = nil;
  preparedSource = nil;
}

// The local monitor runs before Chromium receives mouse movement. Once any
// unclaimed drag event has been forwarded, that press belongs to Chromium.
void InstallMouseMonitor(Napi::Env env) {
  if (mouseMonitor != nil) return;
  callbackContext = std::make_unique<Napi::AsyncContext>(env, "overlook-photo-drag");
  mouseMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:
      NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp | NSEventMaskLeftMouseDragged
      handler:^NSEvent* (NSEvent* event) {
    NSWindow* owningWindow = activeSources.lastObject.view.window;
    if (event.type == NSEventTypeLeftMouseDown) {
      claimedPress = false;
      ClearGesture();
      if (owningWindow == nil) {
        [activeSources removeAllObjects];
        pointerDown = event;
      }
      return event;
    }
    if (event.type == NSEventTypeLeftMouseUp) {
      claimedPress = false;
      ClearGesture();
      return event;
    }
    if (claimedPress || (owningWindow != nil && event.window == owningWindow)) return nil;
    if (pointerDown == nil || pointerDown.window == nil || event.window != pointerDown.window) {
      ClearGesture();
      return event;
    }
    OverlookDragSource* source = preparedSource;
    if (source == nil) {
      ClearGesture();
      TraceSession("chromium-fallback");
      return event;
    }
    NSPoint down = pointerDown.locationInWindow;
    NSPoint current = event.locationInWindow;
    if (std::hypot(current.x - down.x, current.y - down.y) < 5.0) return nil;
    NSEvent* initiatingEvent = pointerDown;
    ClearGesture();
    // Suppress any remaining mouse movement from this press, including
    // movement after Escape and before the button is released.
    claimedPress = true;
    if ([source beginWithMouseDown:initiatingEvent]) return nil;
    claimedPress = false;
    TraceSession("chromium-fallback");
    return event;
  }];
}

Napi::Value Status(const Napi::CallbackInfo& info) {
  if (!NSThread.isMainThread || info.Length() != 1 || !info[0].IsString()) return Napi::Boolean::New(info.Env(), false);
  @try {
    const std::string bundle = info[0].As<Napi::String>().Utf8Value();
    if (!HasTrustedSignature(bundle)) return Napi::Boolean::New(info.Env(), false);
    InstallMouseMonitor(info.Env());
    if (mouseMonitor != nil) trustedBundle = String(bundle);
    return Napi::Boolean::New(info.Env(), mouseMonitor != nil);
  } @catch (NSException* exception) {
    return Napi::Boolean::New(info.Env(), false);
  }
}

#ifdef OVERLOOK_NATIVE_DRAG_PROBE
Napi::Value InstallInitiationProbe(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!NSThread.isMainThread || info.Length() != 2 || !info[0].IsString() || !info[1].IsBuffer()) {
    return Napi::Boolean::New(env, false);
  }
  Napi::Buffer<std::uint8_t> handle = info[1].As<Napi::Buffer<std::uint8_t>>();
  if (handle.Length() != sizeof(void*)) return Napi::Boolean::New(env, false);
  @try {
    if (!HasTrustedSignature(info[0].As<Napi::String>().Utf8Value())) return Napi::Boolean::New(env, false);
    void* view = nullptr;
    std::memcpy(&view, handle.Data(), sizeof(view));
    return Napi::Boolean::New(env, InstallDragInitiationProbe(view));
  } @catch (NSException* exception) {
    return Napi::Boolean::New(env, false);
  }
}
#endif

Napi::Value PrepareDrag(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!NSThread.isMainThread || info.Length() != 8 || !info[0].IsString() || !info[1].IsBuffer() ||
      !info[2].IsArray() || !info[3].IsBuffer() || !info[4].IsObject() || !info[5].IsFunction() ||
      !info[6].IsFunction() || !info[7].IsObject()) {
    return Napi::Boolean::New(env, false);
  }
  if (pointerDown == nil || preparedSource != nil || activeSources.count != 0) return Napi::Boolean::New(env, false);
  @try {
    if (trustedBundle == nil || ![trustedBundle isEqualToString:String(info[0].As<Napi::String>().Utf8Value())]) {
      return Napi::Boolean::New(env, false);
    }
    Napi::Buffer<std::uint8_t> handle = info[1].As<Napi::Buffer<std::uint8_t>>();
    if (handle.Length() != sizeof(void*)) return Napi::Boolean::New(env, false);
    void* pointer = nullptr;
    std::memcpy(&pointer, handle.Data(), sizeof(pointer));
    NSView* view = (__bridge NSView*)pointer;
    NSEvent* event = pointerDown;
    if (view == nil || view.window == nil || view.window != event.window || !view.window.isKeyWindow) {
      return Napi::Boolean::New(env, false);
    }
    Napi::Object gesture = info[4].As<Napi::Object>();
    Napi::Value x = gesture.Get("screenX");
    Napi::Value y = gesture.Get("screenY");
    Napi::Value time = gesture.Get("time");
    if (!x.IsNumber() || !y.IsNumber() || !time.IsNumber()) return Napi::Boolean::New(env, false);
    NSPoint screen = [view.window convertPointToScreen:event.locationInWindow];
    double screenY = NSMaxY(NSScreen.screens.firstObject.frame) - screen.y;
    double epochTime = 1000.0 * (NSDate.date.timeIntervalSince1970 - NSProcessInfo.processInfo.systemUptime + event.timestamp);
    // Chromium screen coordinates use the same screen points with a top-left
    // origin. Match both the location and time of this still-unclaimed press.
    if (!(std::abs(screen.x - x.As<Napi::Number>().DoubleValue()) <= 2.0 &&
          std::abs(screenY - y.As<Napi::Number>().DoubleValue()) <= 2.0 &&
          std::abs(epochTime - time.As<Napi::Number>().DoubleValue()) <= 60.0)) {
      TraceSession("pointer-mismatch");
      return Napi::Boolean::New(env, false);
    }

    auto callbacks = std::make_shared<Callbacks>();
    callbacks->request = Napi::Persistent(info[5].As<Napi::Function>());
    callbacks->ended = Napi::Persistent(info[6].As<Napi::Function>());
    Napi::Object lifecycle = info[7].As<Napi::Object>();
    Napi::Value mayBegin = lifecycle.Get("mayBegin");
    Napi::Value began = lifecycle.Get("began");
    if (!mayBegin.IsFunction() || !began.IsFunction()) return Napi::Boolean::New(env, false);
    callbacks->mayBegin = Napi::Persistent(mayBegin.As<Napi::Function>());
    callbacks->began = Napi::Persistent(began.As<Napi::Function>());
    Napi::Buffer<std::uint8_t> data = info[3].As<Napi::Buffer<std::uint8_t>>();
    if (data.Length() == 0 || data.Length() > 8192) return Napi::Boolean::New(env, false);
    NSData* customData = [NSData dataWithBytes:data.Data() length:data.Length()];
    Napi::Array input = info[2].As<Napi::Array>();
    if (input.Length() == 0 || input.Length() > 100) return Napi::Boolean::New(env, false);

    NSMutableArray<NSDraggingItem*>* draggingItems = [NSMutableArray arrayWithCapacity:input.Length()];
    NSMutableArray<OverlookPromiseDelegate*>* delegates = [NSMutableArray arrayWithCapacity:input.Length()];
    for (std::uint32_t index = 0; index < input.Length(); ++index) {
      Napi::Value value = input[index];
      if (!value.IsObject()) return Napi::Boolean::New(env, false);
      Napi::Object item = value.As<Napi::Object>();
      Napi::Value tokenValue = item.Get("token");
      Napi::Value nameValue = item.Get("fileName");
      Napi::Value typeValue = item.Get("fileType");
      if (!tokenValue.IsString() || !nameValue.IsString() || !typeValue.IsString()) return Napi::Boolean::New(env, false);
      std::string rawToken = tokenValue.As<Napi::String>().Utf8Value();
      std::string rawName = nameValue.As<Napi::String>().Utf8Value();
      std::string rawType = typeValue.As<Napi::String>().Utf8Value();
      if (rawToken.find('\0') != std::string::npos || rawName.find('\0') != std::string::npos || rawType.find('\0') != std::string::npos ||
          rawName == "." || rawName == "..") {
        return Napi::Boolean::New(env, false);
      }
      NSString* token = String(rawToken);
      NSString* name = String(rawName);
      NSString* type = String(rawType);
      if (token.length == 0 || name.length == 0 || [name containsString:@"/"] || [name containsString:@"\\"] ||
          [name containsString:@":"] || type.length == 0) {
        return Napi::Boolean::New(env, false);
      }

      OverlookPromiseDelegate* delegate = [[OverlookPromiseDelegate alloc] initWithCallbacks:callbacks];
      delegate.token = token;
      delegate.fileName = name;
      OverlookPromiseProvider* provider = [[OverlookPromiseProvider alloc] initWithFileType:type delegate:delegate];
      provider.chromiumCustomData = customData;
      NSDraggingItem* draggingItem = [[NSDraggingItem alloc] initWithPasteboardWriter:provider];
      NSImage* icon = [NSImage imageNamed:NSImageNameMultipleDocuments];
      NSPoint location = [view convertPoint:event.locationInWindow fromView:nil];
      const CGFloat offset = static_cast<CGFloat>(index % 5) * 3.0;
      [draggingItem setDraggingFrame:NSMakeRect(location.x + offset - 24.0, location.y - offset - 24.0, 48.0, 48.0) contents:icon];
      [draggingItems addObject:draggingItem];
      [delegates addObject:delegate];
    }

    OverlookDragSource* source = [[OverlookDragSource alloc] initWithCallbacks:callbacks];
    source.promiseDelegates = delegates;
    source.items = draggingItems;
    source.view = view;
    preparedSource = source;
    TraceSession("prepared");
    return Napi::Boolean::New(env, true);
  } @catch (NSException* exception) {
    return Napi::Boolean::New(env, false);
  }
}

void CompleteOnMain(std::string requestId, bool failed) {
  auto found = pending.find(requestId);
  if (found == pending.end()) return;
  void (^handler)(NSError*) = found->second.handler;
  pending.erase(found);
  TraceSession(failed ? "promise-refused" : "promise-completed");
  handler(failed ? DragError() : nil);
}

Napi::Value Complete(const Napi::CallbackInfo& info) {
  if (info.Length() != 2 || !info[0].IsString() || (!info[1].IsNull() && !info[1].IsString())) return info.Env().Undefined();
  std::string requestId = info[0].As<Napi::String>().Utf8Value();
  const bool failed = !info[1].IsNull();
  if (NSThread.isMainThread) CompleteOnMain(std::move(requestId), failed);
  else dispatch_async(dispatch_get_main_queue(), ^{ CompleteOnMain(requestId, failed); });
  return info.Env().Undefined();
}

Napi::Value CancelAll(const Napi::CallbackInfo& info) {
  auto cancel = [] {
    preparedSource = nil;
    std::vector<std::string> requestIds;
    requestIds.reserve(pending.size());
    for (const auto& entry : pending) requestIds.push_back(entry.first);
    for (const std::string& requestId : requestIds) CompleteOnMain(requestId, true);
  };
  if (NSThread.isMainThread) cancel();
  else dispatch_async(dispatch_get_main_queue(), cancel);
  return info.Env().Undefined();
}

void Cleanup(void*) {
  environmentAlive.store(false, std::memory_order_release);
  if (mouseMonitor != nil) [NSEvent removeMonitor:mouseMonitor];
  mouseMonitor = nil;
  trustedBundle = nil;
  ClearGesture();
  pending.clear();
  activeSources = nil;
  callbackContext.reset();
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  napi_add_env_cleanup_hook(env, Cleanup, nullptr);
  exports.Set("status", Napi::Function::New(env, Status));
#ifdef OVERLOOK_NATIVE_DRAG_PROBE
  exports.Set("installInitiationProbe", Napi::Function::New(env, InstallInitiationProbe));
#endif
  exports.Set("prepareDrag", Napi::Function::New(env, PrepareDrag));
  exports.Set("complete", Napi::Function::New(env, Complete));
  exports.Set("cancelAll", Napi::Function::New(env, CancelAll));
  return exports;
}

}  // namespace

NODE_API_MODULE(overlook_native_drag, Init)
