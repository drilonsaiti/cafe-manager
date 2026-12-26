/**
 * Every call the window may make to the core. The preload only forwards these names (a test keeps the list equal
 * to the core's api object), so nothing else can ever be invoked from the page.
 */
export const CHANNELS = [
    'login', 'logout', 'setOwnPin', 'confirmPin', 'getBootData', 'listEmployees', 'saveEmployee', 'listTables',
    'saveTable', 'moveTable', 'deleteTable', 'deleteOrder', 'listCategories', 'saveCategory', 'listProducts',
    'saveProduct', 'deleteProduct', 'deleteCategory', 'getTableOrder', 'getStock', 'getTableWorkspace', 'getOrder',
    'addItem', 'changeQty', 'removeItem', 'moveOrder', 'payOrder', 'payItems', 'printOrder', 'previewReceipt',
    'previewSample', 'testPrint', 'listPrinters', 'listOrders', 'resetBusinessData', 'report', 'exportCsv',
    'getSettings', 'saveSettings', 'backupNow', 'restoreBackup',
    'setItemNote', 'setDiscount', 'getAlerts', 'getDrawer', 'setFloat', 'addCashMove', 'countCash', 'daySummary',
    'printDaySummary'
] as const
