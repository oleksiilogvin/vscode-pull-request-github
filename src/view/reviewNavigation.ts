/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { PullRequestChangesTreeDataProvider } from './prChangesTreeDataProvider';
import { PullRequestsTreeDataProvider } from './prsTreeDataProvider';
import { FileChangeNode } from './treeNodes/fileChangeNode';
import { PRNode } from './treeNodes/pullRequestNode';
import { TreeNode } from './treeNodes/treeNode';
import { ViewedState } from '../common/comment';
import { GitChangeType } from '../common/file';
import { fromPRUri, fromReviewUri, Schemes } from '../common/uri';
import { FolderRepositoryManager } from '../github/folderRepositoryManager';
import { PullRequestModel } from '../github/pullRequestModel';
import { RepositoriesManager } from '../github/repositoriesManager';

interface ActiveReviewFile {
	folderManager: FolderRepositoryManager;
	pullRequest: PullRequestModel;
	fileName: string;
}

function activeUri(): vscode.Uri | undefined {
	const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
	if (input instanceof vscode.TabInputTextDiff) {
		return input.modified;
	}
	if (input instanceof vscode.TabInputText) {
		return input.uri;
	}
	return vscode.window.activeTextEditor?.document.uri;
}

function managerForPath(reposManager: RepositoriesManager, path: string): FolderRepositoryManager | undefined {
	return reposManager.folderManagers
		.filter(manager => path.startsWith(`${manager.repository.rootUri.path.replace(/\/$/, '')}/`))
		.sort((a, b) => b.repository.rootUri.path.length - a.repository.rootUri.path.length)[0];
}

function relativePath(folderManager: FolderRepositoryManager, path: string): string {
	return path.substring(folderManager.repository.rootUri.path.replace(/\/$/, '').length + 1);
}

function activeReviewFile(reposManager: RepositoriesManager): ActiveReviewFile | undefined {
	const uri = activeUri();
	if (!uri) {
		return undefined;
	}
	if (uri.scheme === Schemes.Pr) {
		const params = fromPRUri(uri);
		const folderManager = managerForPath(reposManager, uri.path);
		if (!params || !folderManager) {
			return undefined;
		}
		const repository = folderManager.gitHubRepositories.find(repo => repo.remote.remoteName === params.remoteName);
		const pullRequest = repository?.getExistingPullRequestModel(Number(params.prNumber));
		return pullRequest ? { folderManager, pullRequest, fileName: params.fileName } : undefined;
	}
	let path = uri.path;
	if (uri.scheme === Schemes.Review) {
		const params = fromReviewUri(uri.query);
		if (params.path && params.rootPath) {
			path = params.path.startsWith('/') ? params.path : `${params.rootPath}/${params.path}`;
		}
	} else if (uri.scheme !== Schemes.File) {
		return undefined;
	}
	const folderManager = managerForPath(reposManager, path);
	const pullRequest = folderManager?.activePullRequest;
	return folderManager && pullRequest ? { folderManager, pullRequest, fileName: relativePath(folderManager, path) } : undefined;
}

function fileNodesInViewOrder(node: TreeNode | undefined, out: FileChangeNode[] = []): FileChangeNode[] {
	for (const child of node?.children ?? []) {
		if (child instanceof FileChangeNode) {
			out.push(child);
		} else {
			fileNodesInViewOrder(child, out);
		}
	}
	return out;
}

/** A pull request can be listed in several categories, so the row that shows its files is preferred. */
function shownPRNode(nodes: readonly TreeNode[] | undefined, pullRequest: PullRequestModel): PRNode | undefined {
	let collapsed: PRNode | undefined;
	for (const node of nodes ?? []) {
		if (node instanceof PRNode) {
			if (node.pullRequestModel.equals(pullRequest)) {
				if (node.children?.length) {
					return node;
				}
				collapsed ??= node;
			}
		} else {
			const found = shownPRNode(node.children, pullRequest);
			if (found?.children?.length) {
				return found;
			}
			collapsed ??= found;
		}
	}
	return collapsed;
}

async function shownFileNodes(
	active: ActiveReviewFile,
	changesTree: PullRequestChangesTreeDataProvider,
	prsTree: PullRequestsTreeDataProvider,
): Promise<FileChangeNode[]> {
	if (active.pullRequest.equals(active.folderManager.activePullRequest)) {
		const changesNode = changesTree.getRepositoryChangesNode(active.folderManager);
		const nodes = fileNodesInViewOrder(changesNode?.filesCategoryNode);
		if (nodes.length) {
			return nodes;
		}
	}
	return fileNodesInViewOrder(shownPRNode(prsTree.children, active.pullRequest));
}

function isViewed(pullRequest: PullRequestModel, fileName: string): boolean {
	return pullRequest.fileChangeViewedState[fileName] === ViewedState.VIEWED;
}

function findUnviewed(nodes: FileChangeNode[], pullRequest: PullRequestModel, current: string, direction: 1 | -1): FileChangeNode | undefined {
	const count = nodes.length;
	const index = nodes.findIndex(node => node.fileName === current);
	const start = index === -1 ? (direction === 1 ? -1 : count) : index;
	for (let step = 1; step <= count; step++) {
		const candidate = nodes[(((start + direction * step) % count) + count) % count];
		if (candidate.fileName !== current && !isViewed(pullRequest, candidate.fileName)) {
			return candidate;
		}
	}
	return undefined;
}

function owningView(node: TreeNode, trees: { provider: object; view: vscode.TreeView<TreeNode> }[]): vscode.TreeView<TreeNode> | undefined {
	let parent: unknown = node.parent;
	while (parent instanceof TreeNode) {
		parent = parent.parent;
	}
	return trees.find(tree => tree.provider === parent)?.view;
}

interface VisitedFile {
	pullRequest: PullRequestModel;
	fileName: string;
}

const HISTORY_CAPACITY = 200;

export class ReviewNavigation {
	private readonly _history: VisitedFile[] = [];

	constructor(
		private readonly _reposManager: RepositoriesManager,
		private readonly _changesTree: PullRequestChangesTreeDataProvider,
		private readonly _prsTree: PullRequestsTreeDataProvider,
	) { }

	register(): vscode.Disposable[] {
		this.recordVisit();
		return [
			...[this._changesTree.view, this._prsTree.view].map(view =>
				view.onDidChangeVisibility(e => {
					if (e.visible) {
						void this.selectActiveFile(view);
					}
				}),
			),
			vscode.window.tabGroups.onDidChangeTabs(() => this.recordVisit()),
			vscode.window.onDidChangeActiveTextEditor(() => this.recordVisit()),
		];
	}

	private recordVisit(): void {
		const active = activeReviewFile(this._reposManager);
		if (!active) {
			return;
		}
		const last = this._history[this._history.length - 1];
		if (last && last.fileName === active.fileName && last.pullRequest.equals(active.pullRequest)) {
			return;
		}
		this._history.push({ pullRequest: active.pullRequest, fileName: active.fileName });
		if (this._history.length > HISTORY_CAPACITY) {
			this._history.splice(0, this._history.length - HISTORY_CAPACITY);
		}
	}

	private previousVisited(active: ActiveReviewFile, nodes: FileChangeNode[]): FileChangeNode | undefined {
		for (let index = this._history.length - 1; index >= 0; index--) {
			const visit = this._history[index];
			if (!visit.pullRequest.equals(active.pullRequest) || visit.fileName === active.fileName) {
				continue;
			}
			const node = nodes.find(candidate => candidate.fileName === visit.fileName);
			if (node) {
				this._history.splice(index + 1);
				return node;
			}
		}
		return undefined;
	}

	private async selectActiveFile(view: vscode.TreeView<TreeNode>): Promise<void> {
		const active = activeReviewFile(this._reposManager);
		if (!active) {
			return;
		}
		const root = view === this._changesTree.view
			? (active.pullRequest.equals(active.folderManager.activePullRequest) ? this._changesTree.getRepositoryChangesNode(active.folderManager)?.filesCategoryNode : undefined)
			: shownPRNode(this._prsTree.children, active.pullRequest);
		const node = fileNodesInViewOrder(root).find(candidate => candidate.fileName === active.fileName);
		if (node && view.visible) {
			await node.reveal(node, { select: true, focus: false });
		}
	}

	private async openNode(node: FileChangeNode): Promise<void> {
		await node.resolve();
		if (node.command) {
			await vscode.commands.executeCommand(node.command.command, ...(node.command.arguments ?? []));
		}
		const view = owningView(node, [
			{ provider: this._changesTree, view: this._changesTree.view },
			{ provider: this._prsTree, view: this._prsTree.view },
		]);
		if (view?.visible) {
			await node.reveal(node, { select: true, focus: false });
		}
	}

	private requireActive(): ActiveReviewFile {
		const active = activeReviewFile(this._reposManager);
		if (!active) {
			throw new Error(vscode.l10n.t('Open a file from a pull request first.'));
		}
		return active;
	}

	private async requireNodes(active: ActiveReviewFile): Promise<FileChangeNode[]> {
		const nodes = await shownFileNodes(active, this._changesTree, this._prsTree);
		if (!nodes.length) {
			throw new Error(vscode.l10n.t('Expand pull request #{0} in the GitHub Pull Requests view first.', active.pullRequest.number));
		}
		return nodes;
	}

	async toggleViewed(): Promise<void> {
		const active = this.requireActive();
		if (isViewed(active.pullRequest, active.fileName)) {
			await active.pullRequest.markFiles([active.fileName], true, 'unviewed');
			active.folderManager.setFileViewedContext();
			return;
		}
		await this.markViewedAndOpenNext(active);
	}

	private async markViewedAndOpenNext(active: ActiveReviewFile): Promise<void> {
		const nodes = await this.requireNodes(active);
		const next = findUnviewed(nodes, active.pullRequest, active.fileName, 1);
		const mark = active.pullRequest.markFiles([active.fileName], true, 'viewed').then(() => active.folderManager.setFileViewedContext());
		await Promise.all([mark, next ? this.openNode(next) : undefined]);
		if (!next) {
			vscode.window.showInformationMessage(vscode.l10n.t('All files viewed'));
		}
	}

	async openUnviewed(direction: 1 | -1): Promise<void> {
		const active = this.requireActive();
		const nodes = await this.requireNodes(active);
		const target = findUnviewed(nodes, active.pullRequest, active.fileName, direction);
		if (!target) {
			vscode.window.showInformationMessage(isViewed(active.pullRequest, active.fileName)
				? vscode.l10n.t('All files viewed')
				: vscode.l10n.t('No other unviewed files'));
			return;
		}
		await this.openNode(target);
	}

	async goToChangeOrUnviewedFile(direction: 1 | -1): Promise<void> {
		const inDiff = vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff;
		const editor = vscode.window.activeTextEditor;
		const before = editor?.selection;
		let after: number | undefined;
		if (inDiff) {
			const moved = nextSelectionChange(editor);
			await vscode.commands.executeCommand(direction === 1 ? 'workbench.action.compareEditor.nextChange' : 'workbench.action.compareEditor.previousChange');
			after = (await moved)?.active.line;
		}
		const active = activeReviewFile(this._reposManager);
		if (!active) {
			return;
		}
		if (inDiff && before && after !== undefined && (direction === 1 ? after > before.active.line : after < before.active.line)) {
			return;
		}
		if (direction === 1 && !isViewed(active.pullRequest, active.fileName)) {
			await this.markViewedAndOpenNext(active);
			return;
		}
		const nodes = await this.requireNodes(active);
		const target = direction === 1
			? findUnviewed(nodes, active.pullRequest, active.fileName, direction)
			: this.previousVisited(active, nodes);
		if (!target) {
			if (editor && before) {
				editor.selection = before;
				editor.revealRange(before);
			}
			vscode.window.showInformationMessage(direction === -1
				? vscode.l10n.t('No previously reviewed file')
				: isViewed(active.pullRequest, active.fileName)
					? vscode.l10n.t('All files viewed')
					: vscode.l10n.t('No other unviewed files'));
			return;
		}
		await this.openNode(target);
		if (direction === -1 && vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff) {
			await vscode.commands.executeCommand('workbench.action.compareEditor.previousChange');
		}
	}

	async openLocalFile(): Promise<void> {
		const active = this.requireActive();
		if (active.pullRequest.fileChanges.get(active.fileName)?.status === GitChangeType.DELETE) {
			throw new Error(vscode.l10n.t('{0} is deleted in this pull request, so there is no local file to open.', active.fileName));
		}
		const position = vscode.window.activeTextEditor?.selection.active ?? new vscode.Position(0, 0);
		if (!active.pullRequest.equals(active.folderManager.activePullRequest)) {
			const checkOut = vscode.l10n.t('Check Out Pull Request');
			const openAnyway = vscode.l10n.t('Open Anyway');
			const choice = await vscode.window.showWarningMessage(
				vscode.l10n.t('Pull request #{0} is not checked out.', active.pullRequest.number),
				{ modal: true, detail: vscode.l10n.t('The local file may not contain the pull request\'s changes.') },
				checkOut,
				openAnyway,
			);
			if (choice === undefined) {
				return;
			}
			if (choice === checkOut) {
				await vscode.commands.executeCommand('pr.pick', active.pullRequest);
				if (!await waitForActivePullRequest(active)) {
					return;
				}
			}
		}
		const uri = vscode.Uri.joinPath(active.folderManager.repository.rootUri, active.fileName);
		try {
			await vscode.workspace.fs.stat(uri);
		} catch {
			throw new Error(vscode.l10n.t('{0} does not exist in the local working copy.', active.fileName));
		}
		await vscode.window.showTextDocument(uri, {
			preview: false,
			viewColumn: vscode.ViewColumn.Active,
			selection: new vscode.Range(position, position),
		});
	}
}

const CHECKOUT_WAIT_MS = 10_000;
const SELECTION_WAIT_MS = 300;

function nextSelectionChange(editor: vscode.TextEditor | undefined): Promise<vscode.Selection | undefined> {
	return new Promise(resolve => {
		const timer = setTimeout(() => {
			listener.dispose();
			resolve(undefined);
		}, SELECTION_WAIT_MS);
		const listener = vscode.window.onDidChangeTextEditorSelection(e => {
			if (editor && e.textEditor !== editor) {
				return;
			}
			clearTimeout(timer);
			listener.dispose();
			resolve(e.selections[0]);
		});
	});
}

function waitForActivePullRequest(active: ActiveReviewFile): Promise<boolean> {
	if (active.pullRequest.equals(active.folderManager.activePullRequest)) {
		return Promise.resolve(true);
	}
	return new Promise(resolve => {
		const timer = setTimeout(() => {
			listener.dispose();
			resolve(false);
		}, CHECKOUT_WAIT_MS);
		const listener = active.folderManager.onDidChangeActivePullRequest(() => {
			if (active.pullRequest.equals(active.folderManager.activePullRequest)) {
				clearTimeout(timer);
				listener.dispose();
				resolve(true);
			}
		});
	});
}
