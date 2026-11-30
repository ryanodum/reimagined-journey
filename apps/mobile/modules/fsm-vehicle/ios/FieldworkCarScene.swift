import CarPlay
import UIKit

@objc(FieldworkCarScene)
@MainActor
public final class FieldworkCarScene: UIResponder, CPTemplateApplicationSceneDelegate {
  private var controller: CPInterfaceController?
  private var observations: [NSObjectProtocol] = []
  private var expiry: Timer?
  private var generation = 0
  public func templateApplicationScene(
    _ scene: CPTemplateApplicationScene, didConnect interfaceController: CPInterfaceController
  ) {
    controller = interfaceController
    let center = NotificationCenter.default
    observations = [
      UIApplication.protectedDataWillBecomeUnavailableNotification,
      UIApplication.protectedDataDidBecomeAvailableNotification, VehicleStore.changed,
    ].map { name in
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
        Task { @MainActor in
          guard let self else { return }
          if note.name == UIApplication.protectedDataWillBecomeUnavailableNotification {
            self.hide()
          } else if note.name == UIApplication.protectedDataDidBecomeAvailableNotification {
            self.reload()
          } else {
            self.reload()
          }
        }
      }
    }
    expiry = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self else { return }
        let current = await VehicleStore.shared.read()
        if !UIApplication.shared.isProtectedDataAvailable || current?.itinerary.valid != true {
          self.hide()
        } else if let grant = current,
          Date().timeIntervalSince1970 * 1000 - grant.verifiedAt > 5 * 60 * 1000
        {
          self.reload()
        }
      }
    }
    reload()
  }
  public func templateApplicationScene(
    _ scene: CPTemplateApplicationScene,
    didDisconnectInterfaceController interfaceController: CPInterfaceController
  ) {
    generation += 1
    expiry?.invalidate()
    expiry = nil
    for token in observations { NotificationCenter.default.removeObserver(token) }
    observations = []
    controller = nil
  }
  private func hide() {
    generation += 1
    let row = CPListItem(text: CarError.unavailable.localizedDescription, detailText: nil)
    controller?.setRootTemplate(
      CPListTemplate(title: "Fieldwork", sections: [CPListSection(items: [row])]), animated: false,
      completion: nil)
  }
  private func reload() {
    guard UIApplication.shared.isProtectedDataAvailable else {
      hide()
      return
    }
    let current = generation
    Task { @MainActor in
      do {
        let list = try await VehicleStore.shared.fresh()
        guard current == generation else { return }
        show(list.visits, 0)
      } catch { hide() }
    }
  }
  private func item(_ text: String, _ detail: String? = nil, _ action: @escaping () async -> Void)
    -> CPListItem
  {
    let row = CPListItem(text: text, detailText: detail)
    row.handler = { _, complete in
      Task { @MainActor in
        await action()
        complete()
      }
    }
    return row
  }
  private func show(_ visits: [CarVisit], _ offset: Int) {
    let count = max(1, CPListTemplate.maximumItemCount - 2)
    let end = min(visits.count, offset + count)
    var rows = visits[offset..<end].map { visit in
      item(visit.title, visit.address) { [weak self] in await self?.open(visit) }
    }
    if offset > 0 {
      rows.insert(
        item(carText("Previous visits", "Visitas anteriores")) { [weak self] in
          self?.show(visits, max(0, offset - count))
        }, at: 0)
    }
    if end < visits.count {
      rows.append(
        item(carText("More visits", "Más visitas")) { [weak self] in self?.show(visits, end) })
    }
    if rows.isEmpty {
      rows = [
        CPListItem(
          text: carText("No open visits today", "No hay visitas abiertas hoy"), detailText: nil)
      ]
    }
    controller?.setRootTemplate(
      CPListTemplate(
        title: carText("Today’s visits", "Visitas de hoy"), sections: [CPListSection(items: rows)]),
      animated: false, completion: nil)
  }
  private func open(_ selected: CarVisit) async {
    do {
      let verified = try await VehicleStore.shared.fresh()
      guard let visit = verified.visits.first(where: { $0.id == selected.id }) else {
        throw CarError.invalid
      }
      var rows = [
        item(carText("Directions", "Cómo llegar"), visit.address) { [weak self] in
          await self?.navigate(visit)
        }
      ]
      if visit.canCall {
        rows.append(
          item(carText("Call customer", "Llamar al cliente")) { [weak self] in
            do {
              let response = try await VehicleStore.shared.action(visit.id, "call")
              guard let number = response.dial,
                number.range(of: "^\\+[1-9][0-9]{7,14}$", options: .regularExpression) != nil,
                let url = URL(string: "tel:" + number)
              else { throw CarError.invalid }
              _ = await UIApplication.shared.open(url)
            } catch { self?.note(error.localizedDescription) }
          })
      }
      if visit.canNotify {
        rows.append(item(carText("On my way", "En camino")) { [weak self] in self?.etas(visit) })
      }
      controller?.pushTemplate(
        CPListTemplate(title: visit.title, sections: [CPListSection(items: rows)]), animated: true,
        completion: nil)
    } catch { note(error.localizedDescription) }
  }
  private func navigate(_ selected: CarVisit) async {
    guard UIApplication.shared.isProtectedDataAvailable else {
      hide()
      return
    }
    guard let visits = try? await VehicleStore.shared.fresh(),
      let visit = visits.visits.first(where: { $0.id == selected.id })
    else {
      note(CarError.invalid.localizedDescription)
      return
    }
    let target =
      visit.latitude.flatMap { lat in visit.longitude.map { "\(lat),\($0)" } } ?? visit.address
    var url = URLComponents()
    url.scheme = "geo-navigation"
    url.host = ""
    url.path = "/directions"
    url.queryItems = [URLQueryItem(name: "destination", value: target)]
    if let link = url.url, await UIApplication.shared.open(link) { return }
    var fallback = URLComponents(string: "https://maps.apple.com/")!
    fallback.queryItems = [URLQueryItem(name: "daddr", value: target)]
    if let link = fallback.url { _ = await UIApplication.shared.open(link) }
  }
  private func etas(_ visit: CarVisit) {
    let rows = [5, 15, 30].map { minutes in
      item(carText("Send ETA · \(minutes) minutes", "Enviar llegada · \(minutes) minutos")) {
        [weak self] in
        do {
          _ = try await VehicleStore.shared.action(visit.id, "notify", minutes)
          self?.note(carText("Arrival message submitted", "Mensaje de llegada registrado"))
        } catch { self?.note(error.localizedDescription) }
      }
    }
    controller?.pushTemplate(
      CPListTemplate(
        title: carText("Confirm arrival message", "Confirmar aviso de llegada"),
        sections: [CPListSection(items: rows)]), animated: true, completion: nil)
  }
  private func note(_ text: String) {
    controller?.pushTemplate(
      CPListTemplate(
        title: "Fieldwork",
        sections: [CPListSection(items: [CPListItem(text: text, detailText: nil)])]),
      animated: true, completion: nil)
  }
}
