// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import './styles.css';
import type * as nbformat from '@jupyterlab/nbformat';
import { ActivationFunction, OutputItem, RendererContext } from 'vscode-notebook-renderer';
import { createDeferred, Deferred } from '../../../../platform/common/utils/async';
import { NotebookMetadata } from '../../../../platform/common/utils';
import { noop } from '../../../../platform/common/utils/misc';
import { logErrorMessage } from '../../react-common/logger';

function convertVSCodeOutputToExecuteResultOrDisplayData(outputItem: OutputItem):
    | (nbformat.IMimeBundle & {
          model_id: string;
          version_major: number;
          /**
           * This property is only used & added in tests.
           */
          _vsc_test_cellIndex?: number;
      })
    | undefined {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return outputItem.mime.toLowerCase().includes('json') ? outputItem.json() : (outputItem.text() as any);
}

/**
 * Error to be throw to to notify VS Code that it should render the output with the next available mime type.
 */
class FallbackRenderer extends Error {
    constructor() {
        super();
        this.name = 'vscode.fallbackToNextRenderer';
    }
}

/**
 * How long to wait for the Kernel script before giving up.
 */
const KERNEL_SCRIPT_TIMEOUT_MS = 10_000;

/**
 * Gets the renderer function exposed by the Kernel script.
 * Call this only if we know that a kernel has been selected.
 *
 * VS Code loads the Kernel script (a `notebookPreload`) when it creates the webview of a notebook.
 * If this extension was installed while the notebook was open, then the script will never get loaded into that webview.
 */
async function getRendererFunction() {
    return new Promise<Function>((resolve, reject) => {
        const giveUpAt = Date.now() + KERNEL_SCRIPT_TIMEOUT_MS;
        const getRendererFuncImpl = () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const ipywidgetsKernel = (window as any).ipywidgetsKernel;
            if (ipywidgetsKernel?.renderOutput) {
                ipywidgetsKernel.initialize();
                resolve(ipywidgetsKernel.renderOutput);
            } else if (Date.now() >= giveUpAt) {
                reject(new Error('The scripts for Jupyter Widgets are not loaded. Close and reopen the notebook.'));
            } else {
                setTimeout(getRendererFuncImpl, 100);
            }
        };
        getRendererFuncImpl();
    });
}
export const activate: ActivationFunction = (context) => {
    const logger = (message: string, category?: 'info' | 'error') => {
        if (context.postMessage) {
            context.postMessage({
                command: 'log',
                message,
                category
            });
        }
        if (category === 'error') {
            console.error(message);
        }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).jupyter_vscode_rendererContext = context;
    logger('Jupyter IPyWidget Renderer Activated');
    hookupTestScripts(context);
    const modelAvailabilityResponse = new Map<string, Deferred<{ hasWidgetState: boolean; kernelSelected: boolean }>>();
    const rendererInitPromise = createDeferred<{
        version?: 7 | 8;
        widgetState?: NotebookMetadata['widgets'];
        widgetStateLoaded: boolean;
        kernelSelected: boolean;
    }>();
    if (context.postMessage) {
        context.postMessage({ command: 'ipywidget-renderer-loaded' });
    }
    if (context.onDidReceiveMessage) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        context.onDidReceiveMessage(async (e: any) => {
            if (e.command === 'query-widget-state' && e.model_id) {
                modelAvailabilityResponse.get(e.model_id)?.resolve(e);
                modelAvailabilityResponse.delete(e.model_id);
            }
            if (e.command === 'ipywidget-renderer-init') {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const ipywidgetsKernel = (window as any).ipywidgetsKernel;
                if (e.version) {
                    // Load the specific version of the widget scripts
                    const widgets7Promise = new Promise<void>((resolve) => {
                        const checkIfLoaded = () => {
                            // eslint-disable-next-line @typescript-eslint/no-explicit-any
                            if ((window as any).vscIPyWidgets7) {
                                return resolve();
                            }
                            setTimeout(checkIfLoaded, 500);
                        };
                        setTimeout(checkIfLoaded, 500);
                    });
                    const widgets8Promise = new Promise<void>((resolve) => {
                        const checkIfLoaded = () => {
                            // eslint-disable-next-line @typescript-eslint/no-explicit-any
                            if ((window as any).vscIPyWidgets8) {
                                return resolve();
                            }
                            setTimeout(checkIfLoaded, 500);
                        };
                        setTimeout(checkIfLoaded, 500);
                    });
                    await Promise.all([widgets7Promise, widgets8Promise]);
                    const unloadWidgets8 = () => {
                        try {
                            // eslint-disable-next-line @typescript-eslint/no-explicit-any
                            (window as any).vscIPyWidgets8.unload();
                        } catch {
                            //
                        }
                    };
                    const unloadWidgets7 = () => {
                        try {
                            // eslint-disable-next-line @typescript-eslint/no-explicit-any
                            (window as any).vscIPyWidgets7.unload();
                        } catch {
                            //
                        }
                    };
                    if (e.version === 7) {
                        unloadWidgets8();
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any
                        (window as any).vscIPyWidgets7.load();
                        logger('Loaded IPYWidgets 7.x', 'info');
                    } else if (e.version === 8) {
                        unloadWidgets7();
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any
                        (window as any).vscIPyWidgets8.load();
                        logger('Loaded IPYWidgets 8.x', 'info');
                    }
                }
                if (e.widgetState && ipywidgetsKernel && e.version) {
                    await ipywidgetsKernel.restoreWidgets(e.widgetState);
                    rendererInitPromise.resolve(Object.assign({}, e, { widgetStateLoaded: true }));
                } else {
                    rendererInitPromise.resolve(Object.assign({}, e, { widgetStateLoaded: false }));
                }
            }
        });
    }
    /**
     * Its possible user has opened a notebook with widget output, in this case
     * the kernel might not be running or the kernel doesn't have the state information
     * for the widget (as this widget could be from a previous session).
     * This function will tell us whether the current kernel has the necessary state required to render this widget.
     */
    async function doesKernelHaveWidgetState(
        model_id: string
    ): Promise<{ hasWidgetState: boolean; kernelSelected: boolean }> {
        if (!context.postMessage) {
            return { hasWidgetState: false, kernelSelected: false };
        }
        const deferred =
            modelAvailabilityResponse.get(model_id) ||
            createDeferred<{ hasWidgetState: boolean; kernelSelected: boolean }>();
        modelAvailabilityResponse.set(model_id, deferred);
        context.postMessage({ command: 'query-widget-state', model_id });
        return deferred.promise;
    }
    return {
        /**
         * It is possible for another Widget to get rendered in the same OutputItem.
         * Basically we have an existing widget, then change the code in the cell,
         * Now the previous output gets cleared and new output is added to the cell.
         * Since both operations happen at the same time, we do not clear the output,
         * instead the renderOutputItem is called with the new data for the same output element and same output item Id.
         * See https://github.com/microsoft/vscode-jupyter/issues/14161
         */
        async renderOutputItem(outputItem: OutputItem, element: HTMLElement, _signal: AbortController) {
            logger(`Got item for Rendering ${outputItem.id}}`);
            try {
                const widgetModel = convertVSCodeOutputToExecuteResultOrDisplayData(outputItem);
                if (!widgetModel) {
                    logger(`Error: Model not found to render output ${outputItem.id}`, 'error');
                    throw new FallbackRenderer();
                }
                // Query this state when loading ipywidgets from the notebook metadata.
                // const info = await rendererInitPromise.promise;
                const renderOutputFuncPromise = getRendererFunction();
                // Not awaited when rendering a fallback, in which case it does not matter if this fails.
                renderOutputFuncPromise.catch(noop);
                const { hasWidgetState, kernelSelected } = await doesKernelHaveWidgetState(widgetModel.model_id);
                const renderOutputFunc = hasWidgetState && kernelSelected ? await renderOutputFuncPromise : undefined;
                if (!hasWidgetState) {
                    logger(
                        `Model not found in Kernel state to render output ${outputItem.id}, rendering a fallback mime type`,
                        'info'
                    );
                    throw new FallbackRenderer();
                }
                if (!kernelSelected) {
                    logger(`No Kernel selected, hence not rendering widget output ${outputItem.id}`, 'error');
                    throw new FallbackRenderer();
                }
                if (renderOutputFunc) {
                    logger(`Rendering ${outputItem.id} widget renderer found *************`);
                    element.className = (element.className || '') + ' cell-output-ipywidget-background';
                    return renderOutputFunc(outputItem, widgetModel, element, logger, doesKernelHaveWidgetState);
                }
                throw new FallbackRenderer();
            } catch (ex) {
                logErrorMessage(`Failed to render output ${outputItem.id}, ${ex}`);
                throw ex;
            } finally {
                sendRenderOutputItem(context, outputItem, element);
            }
        },
        disposeOutputItem(id?: string) {
            logger(`Disposing rendered output for ${id}`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const disposeOutputFunc = (window as any).ipywidgetsKernel?.disposeOutput;
            if (disposeOutputFunc) {
                return disposeOutputFunc(id);
            }
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
};

function hookupTestScripts(context: RendererContext<unknown>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anyWindow = window as any;
    if (!anyWindow.widgetEntryPoint || typeof anyWindow.widgetEntryPoint.initialize !== 'function') {
        if (context.postMessage) {
            context.postMessage({
                command: 'log',
                message: 'Hook not registered'
            });
        }
        return;
    }
    anyWindow.widgetEntryPoint.initialize(context);
}
function sendRenderOutputItem(context: RendererContext<unknown>, outputItem: OutputItem, element: HTMLElement) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anyWindow = window as any;
    if (!anyWindow.widgetEntryPoint || typeof anyWindow.widgetEntryPoint.renderOutputItem !== 'function') {
        return;
    }
    if (context.postMessage) {
        context.postMessage({
            command: 'log',
            message: 'rendering output'
        });
    }
    anyWindow.widgetEntryPoint.renderOutputItem(outputItem, element);
}
