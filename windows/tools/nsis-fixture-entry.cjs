'use strict';
// Installer fixture only. Never load production controller, settings, ports,
// credentials or Browser Host, even if an installer tries to start the EXE.
const {app}=require('electron');
app.setAppUserModelId('ru.mcpgo.fixture.nsis20261129');
app.exit(0);
