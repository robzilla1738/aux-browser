import AuxRemote
import SwiftUI

struct ModelUsageView: View {
    private typealias Report = RemoteModelUsageReport

    private struct Scope: Hashable {
        let account: String
        let host: String
        let period: Report.Period
        let project: Report.ProjectFilter
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var showsSessions = false
    @State private var period = Report.Period.month
    @State private var project = Report.ProjectFilter.all
    @State private var projects: [Report.Project] = []
    @State private var loaded: (scope: Scope, report: Report)?
    @State private var problem: (scope: Scope, message: String)?

    private var scope: Scope? {
        guard model.remote.features.contains(.modelUsageReport),
              let account = model.remote.account, let host = model.remote.host?.id else { return nil }
        return Scope(account: account, host: host, period: period, project: project)
    }

    var body: some View {
        Form {
            Group {
                if model.remote.isReady {
                    Section {
                        Button { showsSessions = true } label: {
                            Label("Local Sessions", systemImage: "bubble.left.and.bubble.right")
                        }
                    } footer: {
                        Text("Search Aux and other tools on this Mac across all projects and dates.")
                    }
                }
                Section {
                    Picker("Time Range", selection: $period) {
                        ForEach(Report.Period.allCases, id: \.self) { value in
                            Text("Last \(value.rawValue) days").tag(value)
                        }
                    }
                    Picker("Project", selection: $project) {
                        Text("All Projects").tag(Report.ProjectFilter.all)
                        Text("No Project").tag(Report.ProjectFilter.unassigned)
                        ForEach(projects) { value in
                            Text(value.name).tag(Report.ProjectFilter.project(value.id))
                        }
                    }
                } header: {
                    if let host = model.remote.host?.name { Text(host) }
                }
                if let scope {
                    if let loaded, loaded.scope == scope {
                        if !loaded.report.windows.isEmpty { windows(loaded.report.windows) }
                        if loaded.report.groups.isEmpty {
                            Section("Usage") {
                                Text("No usage recorded for this period and Project.")
                                    .foregroundStyle(palette.inkSecondary)
                            }
                        } else {
                            usage(loaded.report)
                        }
                    } else if problem?.scope != scope {
                        Section { LoadingSkeleton(.rows).accessibilityLabel("Loading Model Usage…") }
                    }
                    if let problem, problem.scope == scope {
                        Section {
                            Text(problem.message).foregroundStyle(palette.inkSecondary)
                            Button("Retry") { Task { await load(scope) } }
                        }
                    }
                } else {
                    Section {
                        Text("Connect to a paired Mac with Model Usage to view its report.")
                            .foregroundStyle(palette.inkSecondary)
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .navigationTitle("Model Usage")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showsSessions) {
            CodeOtherToolsSheet(project: nil).environment(\.palette, palette)
        }
        .task(id: scope) {
            if let scope { await load(scope) }
        }
        .refreshable {
            if let scope { await load(scope) }
        }
        .onChange(of: scope?.host) { _, _ in
            projects = []
            project = .all
        }
        .onChange(of: scope?.account) { _, _ in
            projects = []
            project = .all
        }
    }

    private func usage(_ report: Report) -> some View {
        Section {
            ForEach(report.groups) { group in
                VStack(alignment: .leading, spacing: 9) {
                    HStack(alignment: .top, spacing: 9) {
                        if let provider = group.provider { ProviderTile(provider: provider, size: 24) }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(modelName(group)).font(AuxFont.headline)
                                .foregroundStyle(palette.ink)
                                .accessibilityAddTraits(.isHeader)
                            if let provider = group.provider {
                                Text(model.remote.providerDisplayName(provider))
                                    .font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                            }
                            Text(group.projectName ?? (group.projectID == nil ? "No Project" : "Project name unavailable"))
                                .font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                        }
                    }
                    metric("Total tokens", value: group.totalTokens.formatted())
                    metric("Input tokens", value: group.input.formatted())
                    metric("Output tokens", value: group.output.formatted())
                    metric("Cache read tokens", value: group.cacheRead.formatted())
                    metric("Cache write tokens", value: group.cacheWrite.formatted())
                    if let usd = group.reportedUSD { metric("Reported cost", value: price(usd)) }
                    if let usd = group.estimatedUSD { metric("Estimated cost", value: price(usd)) }
                    if let usd = group.equivalentUSD { metric("API-equivalent value", value: price(usd)) }
                    let missingPrice = group.reportedUSD == nil && group.estimatedUSD == nil && group.equivalentUSD == nil
                    if group.unknownPrices > 0 || missingPrice {
                        Text(missingPrice ? "Price unavailable" : "Some prices are unavailable")
                            .font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                    }
                }
                .padding(.vertical, 6)
            }
        } header: {
            Text("Usage by Model")
        } footer: {
            Text("API-equivalent value estimates what the same usage would cost at API rates. Reported and estimated costs are shown separately.")
        }
    }

    private func windows(_ windows: [Report.Window]) -> some View {
        Section {
            ForEach(windows) { window in
                VStack(alignment: .leading, spacing: 12) {
                    Text(model.remote.providerDisplayName(window.provider)).font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text("Last observed \(window.observedAt.formatted(date: .abbreviated, time: .shortened))")
                        .font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                    ForEach(window.limits) { limit in
                        VStack(alignment: .leading, spacing: 5) {
                            let remaining = (100 - limit.usedPercent) / 100
                            ProgressView(value: remaining) {
                                metric(limit.label, value: "\(remaining.formatted(.percent.precision(.fractionLength(0)))) left")
                            }
                            .accessibilityLabel(limit.label)
                            .accessibilityValue("\(remaining.formatted(.percent.precision(.fractionLength(0)))) left")
                            if let reset = limit.resetsAt {
                                Text("Resets \(reset.formatted(date: .abbreviated, time: .shortened))")
                                    .font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                            }
                        }
                    }
                }
                .padding(.vertical, 6)
            }
        } header: {
            Text("Subscription Limits")
        } footer: {
            Text("These are the last limits your Mac observed in Aux.")
        }
    }

    private func metric(_ label: String, value: String) -> some View {
        LabeledContent(label, value: value)
            .font(AuxFont.callout)
            .foregroundStyle(palette.ink)
            .accessibilityElement(children: .combine)
    }

    private func modelName(_ group: Report.Group) -> String {
        if let provider = group.provider, let id = group.modelID,
           let option = model.remote.model(for: .init(provider: provider, modelId: id)) { return option.name }
        return group.modelID ?? "Model not recorded"
    }

    private func price(_ usd: Double) -> String {
        usd.formatted(.currency(code: "USD").precision(.fractionLength(2...6)))
    }

    private func load(_ request: Scope) async {
        guard scope == request else { return }
        problem = nil
        do {
            let fetched = try await model.remote.modelUsage(host: request.host, period: request.period, project: request.project)
            guard scope == request, !Task.isCancelled else { return }
            loaded = (request, fetched)
            projects = fetched.projects
            model.remote.syncQuotaToWidget(report: fetched, hostID: request.host)
        } catch is CancellationError {
        } catch {
            guard scope == request, !Task.isCancelled else { return }
            problem = (request, error.localizedDescription)
        }
    }
}
