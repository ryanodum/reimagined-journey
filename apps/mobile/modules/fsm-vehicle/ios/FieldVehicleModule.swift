import ExpoModulesCore
import Foundation
import Darwin
import Security

struct CarVisit: Codable {
  let id: String
  let title: String
  let address: String
  let latitude: Double?
  let longitude: Double?
  let canCall: Bool
  let canNotify: Bool
}
struct Itinerary: Codable {
  let localDay: String
  let timezone: String
  let expiresAt: String
  let visits: [CarVisit]
  var valid: Bool {
    let date = ISO8601DateFormatter()
    date.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let calendarDay = DateFormatter()
    calendarDay.locale = Locale(identifier: "en_US_POSIX")
    calendarDay.dateFormat = "yyyy-MM-dd"
    calendarDay.timeZone = TimeZone(identifier: timezone)
    return (date.date(from: expiresAt) ?? Date.distantPast) > Date()
      && calendarDay.string(from: Date()) == localDay
  }
}
struct VehicleActionReply: Codable {
  let dial: String?
  let state: String?
}
struct VehicleGrant: Codable {
  let owner: String
  let origin: URL
  let credential: String
  var itinerary: Itinerary
  var verifiedAt: Double
}
enum CarError: LocalizedError {
  case unavailable, offline, expired, invalid, storage
  var errorDescription: String? {
    switch self {
    case .unavailable:
      return carText(
        "Unlock the phone and enable vehicle display in Fieldwork.",
        "Desbloquea el teléfono y activa la pantalla del vehículo en Fieldwork.")
    case .offline:
      return carText("Reconnect to use this action.", "Vuelve a conectarte para usar esta acción.")
    case .expired:
      return carText(
        "Open the field app to refresh access.", "Abre la app de campo para renovar el acceso.")
    case .invalid:
      return carText(
        "This visit or action is no longer available.",
        "Esta visita o acción ya no está disponible.")
    case .storage:
      return carText(
        "Set a device passcode before enabling vehicle display.",
        "Configura un código del teléfono antes de activar la pantalla del vehículo.")
    }
  }
}
func carText(_ en: String, _ es: String) -> String {
  return Locale.preferredLanguages.first?.hasPrefix("es") == true ? es : en
}
actor VehicleStore {
  static let shared = VehicleStore()
  static let changed = Notification.Name("FieldworkVehicleChanged")
  private let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "com.fieldwork.vehicle",
    kSecAttrAccount as String: "authorized-itinerary",
  ]
  func read() -> VehicleGrant? {
    var lookup = query
    lookup[kSecReturnData as String] = true
    lookup[kSecMatchLimit as String] = kSecMatchLimitOne
    var value: CFTypeRef?
    guard SecItemCopyMatching(lookup as CFDictionary, &value) == errSecSuccess,
      let data = value as? Data
    else { return nil }
    return try? JSONDecoder().decode(VehicleGrant.self, from: data)
  }
  func clear() {
    SecItemDelete(query as CFDictionary)
    NotificationCenter.default.post(name: Self.changed, object: nil)
  }
  func write(_ value: VehicleGrant) throws {
    let changed = read()?.credential != value.credential
    let data = try JSONEncoder().encode(value)
    let attrs: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
    ]
    let result = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
    if result == errSecItemNotFound {
      guard SecItemAdd(query.merging(attrs) { _, b in b } as CFDictionary, nil) == errSecSuccess
      else { throw CarError.storage }
    } else if result != errSecSuccess {
      throw CarError.storage
    }
    if changed { NotificationCenter.default.post(name: Self.changed, object: nil) }
  }
  func install(_ raw: String) throws {
    let grant = try JSONDecoder().decode(VehicleGrant.self, from: Data(raw.utf8))
    let scheme = grant.origin.scheme?.lowercased()
    var permitted = scheme == "https"
    #if DEBUG
      permitted =
        permitted
        || (scheme == "http"
          && ["localhost", "127.0.0.1", "::1"].contains(grant.origin.host ?? ""))
    #endif
    guard permitted, grant.origin.user == nil, grant.origin.password == nil,
      grant.credential.hasPrefix("vc1."), grant.itinerary.valid
    else { throw CarError.invalid }
    try write(grant)
  }
  private func call(_ grant: VehicleGrant, _ path: String, _ body: [String: Any]?) async throws
    -> Data
  {
    var req = URLRequest(url: grant.origin.appendingPathComponent(path))
    req.httpMethod = body == nil ? "GET" : "POST"
    req.timeoutInterval = 6
    req.setValue("Bearer " + grant.credential, forHTTPHeaderField: "Authorization")
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let session = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    let (data, response) = try await session.data(for: req)
    guard let status = (response as? HTTPURLResponse)?.statusCode else { throw CarError.offline }
    guard read()?.credential == grant.credential else { throw CarError.unavailable }
    if status == 401 || status == 403 {
      clear()
      throw CarError.expired
    }
    guard status >= 200 && status < 300 else { throw CarError.invalid }
    return data
  }
  func fresh() async throws -> Itinerary {
    guard let grant = read(), grant.itinerary.valid else { throw CarError.unavailable }
    do {
      let data = try await call(grant, "v1/vehicle/itinerary", nil)
      var updated = grant
      updated.itinerary = try JSONDecoder().decode(Itinerary.self, from: data)
      updated.verifiedAt = Date().timeIntervalSince1970 * 1000
      guard updated.itinerary.valid else { throw CarError.expired }
      try write(updated)
      return updated.itinerary
    } catch let error as URLError {
      if let current = read(), current.credential == grant.credential, current.itinerary.valid,
        Date().timeIntervalSince1970 * 1000 - current.verifiedAt < 15 * 60 * 1000
      {
        return current.itinerary
      }
      throw error
    }
  }
  func action(_ visit: String, _ action: String, _ minutes: Int? = nil) async throws
    -> VehicleActionReply
  {
    guard let grant = read(), grant.itinerary.valid,
      grant.itinerary.visits.contains(where: { $0.id == visit })
    else { throw CarError.unavailable }
    var payload: [String: Any] = [
      "visitId": visit, "commandId": UUID().uuidString.lowercased(), "action": action,
    ]
    if let minutes { payload["etaMinutes"] = minutes }
    let data = try await call(grant, "v1/vehicle/action", payload)
    return try JSONDecoder().decode(VehicleActionReply.self, from: data)
  }
}
private final class NoRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) { completionHandler(nil) }
}
public final class FieldVehicleModule: Module {
  public func definition() -> ModuleDefinition {
    Name("FieldVehicle")
    Function("clockEvidence") { () -> [String: Any]? in
      var size = 0
      guard sysctlbyname("kern.bootsessionuuid", nil, &size, nil, 0) == 0, size > 1 else { return nil }
      var bytes = [CChar](repeating: 0, count: size)
      guard sysctlbyname("kern.bootsessionuuid", &bytes, &size, nil, 0) == 0,
        let boot = UUID(uuidString: String(cString: bytes)) else { return nil }
      var scale = mach_timebase_info_data_t()
      mach_timebase_info(&scale)
      let ms = Double(mach_continuous_time()) * Double(scale.numer) / Double(scale.denom) / 1_000_000
      return ["bootId": boot.uuidString, "monotonicMs": Int64(ms)]
    }
    AsyncFunction("excludeFromBackup") { (path: String) throws in
      guard var url = path.hasPrefix("file:") ? URL(string: path) : URL(fileURLWithPath: path) else { throw CarError.storage }
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try url.setResourceValues(values)
    }
    AsyncFunction("set") { (raw: String) async throws in try await VehicleStore.shared.install(raw)
    }
    AsyncFunction("clear") { () async in await VehicleStore.shared.clear() }
    AsyncFunction("status") { (owner: String) async -> String in
      guard let value = await VehicleStore.shared.read() else { return "off" }
      guard value.owner == owner else {
        await VehicleStore.shared.clear()
        return "off"
      }
      return value.itinerary.valid ? "enabled" : "expired"
    }
    AsyncFunction("refresh") { () async throws in _ = try await VehicleStore.shared.fresh() }
  }
}
