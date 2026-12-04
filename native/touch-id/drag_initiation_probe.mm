#import <AppKit/AppKit.h>

#include "drag_initiation_probe.h"

#include <cmath>
#include <cstdio>

namespace {

void Trace(const char* phase, NSUInteger attempt, NSEvent* event = nil, NSDragOperation operation = NSDragOperationNone) {
  std::fprintf(stdout,
               "overlook-drag-probe:{\"layer\":\"appkit\",\"phase\":\"%s\",\"attempt\":%lu,"
               "\"eventType\":%lu,\"eventNumber\":%ld,\"windowNumber\":%ld,\"timestamp\":%.6f,\"operation\":%lu}\n",
               phase, static_cast<unsigned long>(attempt), static_cast<unsigned long>(event.type),
               static_cast<long>(event.eventNumber), static_cast<long>(event.windowNumber),
               event.timestamp, static_cast<unsigned long>(operation));
  std::fflush(stdout);
}

}  // namespace

@interface OverlookDragInitiationProbe : NSView <NSDraggingSource> {
 @private
  NSPoint downLocation_;
  NSUInteger attempt_;
  BOOL armed_;
  BOOL dragging_;
  BOOL moved_;
}
@end

@implementation OverlookDragInitiationProbe

- (void)drawRect:(NSRect)dirtyRect {
  [NSColor.controlBackgroundColor setFill];
  NSRectFill(self.bounds);
  [NSColor.separatorColor setStroke];
  [NSBezierPath strokeRect:NSInsetRect(self.bounds, 0.5, 0.5)];
  [@"AppKit drag surface" drawAtPoint:NSMakePoint(16, 62)
                      withAttributes:@{NSFontAttributeName: [NSFont boldSystemFontOfSize:16],
                                       NSForegroundColorAttributeName: NSColor.labelColor}];
  [@"Drag within this window. Alternate releasing the mouse and pressing Escape."
      drawAtPoint:NSMakePoint(16, 36)
    withAttributes:@{NSFontAttributeName: [NSFont systemFontOfSize:13],
                     NSForegroundColorAttributeName: NSColor.secondaryLabelColor}];
}

- (BOOL)acceptsFirstMouse:(NSEvent*)event {
  return YES;
}

- (void)mouseDown:(NSEvent*)event {
  if (dragging_) {
    Trace("unexpected-mouse-down", attempt_, event);
    return;
  }
  ++attempt_;
  downLocation_ = event.locationInWindow;
  armed_ = YES;
  Trace("mouse-down", attempt_, event);
}

- (void)mouseUp:(NSEvent*)event {
  if (armed_) Trace("mouse-up-without-session", attempt_, event);
  armed_ = NO;
}

- (void)mouseDragged:(NSEvent*)event {
  if (!armed_ || dragging_ || event.type != NSEventTypeLeftMouseDragged || event.window != self.window) return;
  const NSPoint location = event.locationInWindow;
  if (std::hypot(location.x - downLocation_.x, location.y - downLocation_.y) < 5.0) return;
  armed_ = NO;
  dragging_ = YES;
  moved_ = NO;
  Trace("initiate", attempt_, event);
  @try {
    NSPasteboardItem* pasteboard = [[NSPasteboardItem alloc] init];
    if (![pasteboard setString:@"probe" forType:@"com.zts1.overlook.drag-initiation-probe"]) {
      dragging_ = NO;
      Trace("refused", attempt_, event);
      return;
    }
    NSDraggingItem* item = [[NSDraggingItem alloc] initWithPasteboardWriter:pasteboard];
    NSPoint point = [self convertPoint:location fromView:nil];
    [item setDraggingFrame:NSMakeRect(point.x - 20.0, point.y - 20.0, 40.0, 40.0)
                  contents:[NSImage imageNamed:NSImageNameMultipleDocuments]];
    // This NSView owns the gesture before Chromium can start a drag. Use the
    // exact event delivered to this handler and never sample NSApp.currentEvent.
    NSDraggingSession* session = [self beginDraggingSessionWithItems:@[item] event:event source:self];
    if (session == nil) {
      dragging_ = NO;
      Trace("refused", attempt_, event);
      return;
    }
    Trace("session-returned", attempt_, event);
  } @catch (NSException* exception) {
    dragging_ = NO;
    Trace("exception", attempt_, event);
  }
}

- (NSDragOperation)draggingSession:(NSDraggingSession*)session
    sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
  return context == NSDraggingContextWithinApplication ? NSDragOperationCopy : NSDragOperationNone;
}

- (void)draggingSession:(NSDraggingSession*)session willBeginAtPoint:(NSPoint)screenPoint {
  Trace("session-began", attempt_);
}

- (void)draggingSession:(NSDraggingSession*)session movedToPoint:(NSPoint)screenPoint {
  if (moved_) return;
  moved_ = YES;
  Trace("session-moved", attempt_);
}

- (void)draggingSession:(NSDraggingSession*)session endedAtPoint:(NSPoint)screenPoint operation:(NSDragOperation)operation {
  dragging_ = NO;
  Trace("session-ended", attempt_, nil, operation);
}

@end

bool InstallDragInitiationProbe(void* nativeView) {
  if (!NSThread.isMainThread || nativeView == nullptr) return false;
  @try {
    NSView* view = (__bridge NSView*)nativeView;
    NSView* container = view.window.contentView;
    if (container == nil) return false;
    const NSRect bounds = container.bounds;
    const CGFloat margin = 24.0;
    const CGFloat height = 112.0;
    if (NSWidth(bounds) < 2 * margin + 500.0 || NSHeight(bounds) < height + 2 * margin) return false;
    const CGFloat y = container.isFlipped ? NSMaxY(bounds) - margin - height : NSMinY(bounds) + margin;
    NSRect frame = NSMakeRect(NSMinX(bounds) + margin, y, NSWidth(bounds) - 2 * margin, height);
    OverlookDragInitiationProbe* probe = [[OverlookDragInitiationProbe alloc] initWithFrame:frame];
    [container addSubview:probe positioned:NSWindowAbove relativeTo:nil];
    Trace("surface-installed", 0);
    return true;
  } @catch (NSException* exception) {
    Trace("install-exception", 0);
    return false;
  }
}
