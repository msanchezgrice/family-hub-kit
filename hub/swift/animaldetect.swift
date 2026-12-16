// animaldetect: Apple Vision cat and dog detector (on-device, free, macOS only).
// Build:  swiftc -O swift/animaldetect.swift -o ~/familyhub/bin/animaldetect   (install.sh does this)
// Usage:  animaldetect img1.jpg [img2.jpg ...]
// Prints JSON: [{"file": "...", "cats": [{"conf": 0.93, "box": [x0, y0, x1, y1]}], "dogs": [...]}]
// Box is in image fractions with origin at the TOP-left (same as yolodetect.py).
// Runs on the whole frame plus a 3x2 grid of overlapping tiles, because wide-angle camera frames are
// downscaled before detection and a pet can be only a few % of the frame.
import Foundation
import Vision

struct Hit: Codable { let conf: Double; let box: [Double] }
struct Result: Codable { let file: String; let cats: [Hit]; let dogs: [Hit]; let error: String? }

// Regions in Vision coords (origin bottom-left, normalized).
var regions: [CGRect] = [CGRect(x: 0, y: 0, width: 1, height: 1)]
let tw = 0.45, th = 0.6
for col in 0..<3 { for row in 0..<2 {
    regions.append(CGRect(x: Double(col) * (1 - tw) / 2, y: Double(row) * (1 - th), width: tw, height: th))
}}

func iou(_ a: [Double], _ b: [Double]) -> Double {
    let ix = max(0, min(a[2], b[2]) - max(a[0], b[0])), iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    let inter = ix * iy, u = (a[2]-a[0])*(a[3]-a[1]) + (b[2]-b[0])*(b[3]-b[1]) - inter
    return u > 0 ? inter / u : 0
}

func merge(_ list: inout [Hit], _ h: Hit) {
    if let i = list.firstIndex(where: { iou($0.box, h.box) > 0.3 }) {
        if h.conf > list[i].conf { list[i] = h }
    } else { list.append(h) }
}

var out: [Result] = []
for path in CommandLine.arguments.dropFirst() {
    let handler = VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:])
    var cats: [Hit] = [], dogs: [Hit] = []
    var err: String? = nil
    for roi in regions {
        let req = VNRecognizeAnimalsRequest()
        req.regionOfInterest = roi
        do { try handler.perform([req]) } catch { err = "\(error)"; continue }
        for obs in req.results ?? [] {
            // boundingBox is relative to the region of interest; map back to the full image.
            let b = obs.boundingBox
            let x0 = roi.minX + b.minX * roi.width, x1 = roi.minX + b.maxX * roi.width
            let y0 = roi.minY + b.minY * roi.height, y1 = roi.minY + b.maxY * roi.height
            let box = [x0, 1 - y1, x1, 1 - y0].map { Double($0) }
            for label in obs.labels {
                let h = Hit(conf: Double(label.confidence), box: box)
                if label.identifier == VNAnimalIdentifier.cat.rawValue { merge(&cats, h) }
                else if label.identifier == VNAnimalIdentifier.dog.rawValue { merge(&dogs, h) }
            }
        }
    }
    out.append(Result(file: path, cats: cats.sorted { $0.conf > $1.conf }, dogs: dogs.sorted { $0.conf > $1.conf },
                      error: cats.isEmpty && dogs.isEmpty ? err : nil))
}
FileHandle.standardOutput.write(try! JSONEncoder().encode(out))
print()
