import { useState } from "react";
import { Empty } from "../components/ui";
import { BusinessPartnerDirectoryView, HierarchyExplorerView, SourceListMatrixView } from "../components/MasterDataViews";
import { byKey, COLLECTIONS, type CollectionKey } from "../model/collections";
import { useStore, NO_ISSUES } from "../state/store";
import { SettingsEditor } from "./masterdata/Editor";
import { CollectionView } from "./masterdata/CollectionView";
import { DataIndex } from "./masterdata/DataIndex";

export function MasterData({ route }: { route: string[] }) {
  const ds = useStore((s) => s.dataset);
  const issues = useStore((s) => s.validation?.issues ?? NO_ISSUES);
  const rawKey = route[1] || "locations";
  const key = rawKey as CollectionKey;
  const [navCollapsed, setNavCollapsed] = useState(false);

  if (!ds) return null;
  const def = byKey[key];
  const toggleNav = () => setNavCollapsed((v) => !v);
  const body =
    rawKey === "hierarchies" ? (
      <HierarchyExplorerView ds={ds} navCollapsed={navCollapsed} onToggleNav={toggleNav} />
    ) : rawKey === "partners" ? (
      <BusinessPartnerDirectoryView ds={ds} navCollapsed={navCollapsed} onToggleNav={toggleNav} />
    ) : rawKey === "sourcelist" ? (
      <SourceListMatrixView ds={ds} navCollapsed={navCollapsed} onToggleNav={toggleNav} />
    ) : rawKey === "settings" ? (
      <SettingsEditor navCollapsed={navCollapsed} onToggleNav={toggleNav} />
    ) : !def ? (
      <Empty title="Unknown data type" />
    ) : (
      <CollectionView
        key={key}
        ds={ds}
        ckey={key}
        selected={route[2]}
        issues={issues}
        navCollapsed={navCollapsed}
        onToggleNav={toggleNav}
      />
    );

  return (
    <div className={`md-studio ${navCollapsed ? "nav-collapsed" : ""}`} data-testid="master-data-studio">
      {!navCollapsed && <DataIndex ds={ds} current={rawKey} issues={issues} onCollapse={() => setNavCollapsed(true)} />}
      <div className="md-studio-main">{body}</div>
    </div>
  );
}
export { COLLECTIONS };
