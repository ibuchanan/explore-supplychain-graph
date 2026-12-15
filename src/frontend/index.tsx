import ForgeReconciler, { Tab, TabList, TabPanel, Tabs } from "@forge/react";
import React, { useState } from "react";
import { ConnectionWizard } from "./connection-wizard";
import { LogViewer } from "./log-viewer";

function WorkdownAdmin() {
  const [selected, setSelected] = useState(0);
  return (
    <Tabs id="workdown-admin" selected={selected} onChange={setSelected}>
      <TabList>
        <Tab>Connectors</Tab>
        <Tab>Logs</Tab>
      </TabList>
      <TabPanel>
        {selected === 0 && (
          <ConnectionWizard onOpenOperationalLogs={() => setSelected(1)} />
        )}
      </TabPanel>
      <TabPanel>{selected === 1 && <LogViewer />}</TabPanel>
    </Tabs>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <WorkdownAdmin />
  </React.StrictMode>,
);
