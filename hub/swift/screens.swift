// screens: prints every display except the main one as  name<TAB>x<TAB>y<TAB>w<TAB>h  (top-left global coords, points).
// Used by projector-kiosk.sh to find the projector. Build: swiftc -O swift/screens.swift -o ~/familyhub/bin/screens
import AppKit
let screens = NSScreen.screens
guard let main = screens.first else { exit(0) }
let mainH = main.frame.height
for s in screens.dropFirst() {
  let f = s.frame
  print("\(s.localizedName)\t\(Int(f.minX))\t\(Int(mainH - f.maxY))\t\(Int(f.width))\t\(Int(f.height))")
}
