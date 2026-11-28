import {
    CancellationToken,
    DataTransfer,
    DataTransferItem,
    TreeDragAndDropController,
    Uri,
    window,
    workspace,
} from "vscode";
import { store, output, repoProvider } from "../extension";
import { createGitHubBlob, createGitHubCommit, createGitHubTree, FileMode, getGitHubBlob, TypeMode, updateGitHubRef } from "../GitHub/api";
import { TContent, TTreeRename } from "../GitHub/types";
import { SortType } from "../FileSystem/storage";
import { ContentNode, RepoNode } from "./nodes";
import { setSortTypeContext } from "../utils";

const REPO_DRAG_MIME = "application/vnd.code.tree.virtualrepos";
const URI_LIST_MIME = "text/uri-list";
type TreeNode = RepoNode | ContentNode;
type DragPayload =
    | { type: "repositories"; repositories: string[] }
    | { type: "files"; files: { repo: string; path: string }[] };

function canWrite(repo: RepoNode): boolean {
    return repo.repo.permissions?.push === true;
}

function getSafeFileName(name: string): string {
    const fileName = name.split(/[\\/]/).pop()!;
    if (!fileName || fileName === "." || fileName === ".." || fileName.includes("\0")) {
        throw new Error("The dropped item has an invalid file name.");
    }
    return fileName;
}

function getRepository(fullName: string): RepoNode | undefined {
    return store.repos.find((repo) => repo?.full_name.toLowerCase() === fullName.toLowerCase());
}

function getDestination(target: TreeNode): { repo: RepoNode; path: string } {
    if (target instanceof RepoNode) {
        return { repo: target, path: "" };
    }

    const path =
        target.nodeContent.type === "file"
            ? target.path.slice(0, Math.max(0, target.path.lastIndexOf("/")))
            : target.path;
    return { repo: getRepository(`${target.owner}/${target.repo.name}`)!, path };
}

function getTreeFile(repo: RepoNode, path: string): TContent {
    return repo.tree?.tree.find((entry) => entry.path === path) as TContent;
}

async function commitTree(repo: RepoNode, tree: TTreeRename[], message: string): Promise<void> {
    const newTree = await createGitHubTree(repo, tree);
    const commit = await createGitHubCommit(repo, message, newTree!.sha!, [repo.tree?.sha!]);
    await updateGitHubRef(repo, `heads/${repo.repo.default_branch}`, commit!.sha);
}

async function moveFiles(files: { repo: string; path: string }[], target: TreeNode): Promise<void> {
    const destination = getDestination(target);
    if (!destination.repo || !canWrite(destination.repo)) {
        throw new Error("The destination repository is not writable.");
    }

    const sources = files.map(({ repo: repoName, path }) => {
        if (typeof repoName !== "string" || typeof path !== "string" || path.startsWith("/")) {
            throw new Error("The dropped item is not a valid repository file.");
        }

        const repo = getRepository(repoName);
        const file = repo && getTreeFile(repo, path);
        if (!repo || !canWrite(repo) || !file || file.type !== "blob") {
            throw new Error(`The source file ${repoName}/${path} is not writable or no longer exists.`);
        }

        return { repo, path, file };
    });

    const paths = sources.map(({ file }) => {
        const name = getSafeFileName(file!.path!.split("/").pop()!);
        return destination.path ? `${destination.path}/${name}` : name;
    });
    const sourcePaths = new Set(sources.filter((source) => source.repo.full_name === destination.repo.full_name).map((source) => source.path));
    const uniquePaths = new Set(paths);
    if (uniquePaths.size !== paths.length || paths.some((path) => getTreeFile(destination.repo, path) && !sourcePaths.has(path))) {
        throw new Error("A file with the same name already exists in the destination.");
    }

    const moving = sources
        .map((source, index) => ({ ...source, destinationPath: paths[index] }))
        .filter((source) => source.repo.full_name !== destination.repo.full_name || source.path !== source.destinationPath);
    if (moving.length === 0) {
        return;
    }

    if (moving.every((source) => source.repo.full_name === destination.repo.full_name)) {
        const changes: TTreeRename[] = [];
        moving.forEach((source) => {
            changes.push({
                path: source.destinationPath,
                mode: source.file!.mode ?? FileMode.file,
                type: TypeMode.blob,
                sha: source.file!.sha,
            });
            changes.push({
                path: source.path,
                mode: source.file!.mode ?? FileMode.file,
                type: TypeMode.blob,
                sha: null,
            });
        });
        await commitTree(destination.repo, changes, `Move ${sources.map((source) => source.path).join(", ")}`);
    } else {
        const addedFiles = await Promise.all(
            moving.map(async (source) => {
                const content = await getGitHubBlob(source.repo, source.file!.sha!);
                return {
                    path: source.destinationPath,
                    mode: source.file!.mode ?? FileMode.file,
                    type: TypeMode.blob,
                    sha: await createGitHubBlob(destination.repo, content),
                } as TTreeRename;
            })
        );
        const destinationChanges: TTreeRename[] = [
            ...addedFiles,
            ...moving
                .filter((source) => source.repo.full_name === destination.repo.full_name)
                .map((source) => ({
                    path: source.path,
                    mode: source.file!.mode ?? FileMode.file,
                    type: TypeMode.blob,
                    sha: null,
                })),
        ];
        await commitTree(destination.repo, destinationChanges, `Move ${moving.map((source) => source.path).join(", ")}`);

        const sourcesByRepository = new Map<RepoNode, TTreeRename[]>();
        moving.filter((source) => source.repo.full_name !== destination.repo.full_name).forEach((source) => {
            const changes = sourcesByRepository.get(source.repo) ?? [];
            changes.push({
                path: source.path,
                mode: source.file!.mode ?? FileMode.file,
                type: TypeMode.blob,
                sha: null,
            });
            sourcesByRepository.set(source.repo, changes);
        });
        for (const [repo, changes] of sourcesByRepository) {
            await commitTree(repo, changes, `Move ${changes.map((change) => change.path).join(", ")}`);
        }
    }

    repoProvider.refresh();
}

async function addLocalFiles(target: TreeNode, dataTransfer: DataTransfer): Promise<void> {
    const destination = getDestination(target);
    if (!destination.repo || !canWrite(destination.repo)) {
        throw new Error("The destination repository is not writable.");
    }

    const files: { name: string; content: Uint8Array }[] = [];
    const uriList = await dataTransfer.get(URI_LIST_MIME)?.asString();
    if (uriList) {
        const uris = uriList
            .split(/\r?\n/)
            .filter((line) => line && !line.startsWith("#"))
            .map((line) => Uri.parse(line))
            .filter((uri) => uri.scheme === "file");
        for (const uri of uris) {
            files.push({ name: getSafeFileName(uri.path.split("/").pop()!), content: await workspace.fs.readFile(uri) });
        }
    }

    if (files.length === 0) {
        const file = dataTransfer.get("files")?.asFile();
        if (file) {
            const content = file.uri ? await workspace.fs.readFile(file.uri) : await file.data();
            files.push({ name: getSafeFileName(file.name), content });
        }
    }
    if (files.length === 0) {
        return;
    }

    const paths = files.map(({ name }) => (destination.path ? `${destination.path}/${name}` : name));
    if (new Set(paths).size !== paths.length || paths.some((path) => getTreeFile(destination.repo, path))) {
        throw new Error("A file with the same name already exists in the destination.");
    }

    const tree = await Promise.all(
        files.map(async (file, index) => ({
            path: paths[index],
            mode: FileMode.file,
            type: TypeMode.blob,
            sha: await createGitHubBlob(destination.repo, file.content),
        }))
    );
    await commitTree(destination.repo, tree, `Upload ${files.map((file) => file.name).join(", ")}`);
    repoProvider.refresh();
}

export class VirtualReposDragAndDropController implements TreeDragAndDropController<TreeNode> {
    readonly dragMimeTypes = [REPO_DRAG_MIME];
    readonly dropMimeTypes = [REPO_DRAG_MIME, URI_LIST_MIME, "files"];

    handleDrag(source: readonly TreeNode[], dataTransfer: DataTransfer, _token: CancellationToken): void {
        if (source.length > 0 && source.every((node) => node instanceof RepoNode)) {
            dataTransfer.set(
                REPO_DRAG_MIME,
                new DataTransferItem(JSON.stringify({ type: "repositories", repositories: source.map((repo) => (repo as RepoNode).full_name) }))
            );
            return;
        }

        if (
            source.length > 0 &&
            source.every(
                (node) => {
                    if (!(node instanceof ContentNode) || node.nodeContent.type !== "file") {
                        return false;
                    }
                    const repo = getRepository(`${node.owner}/${node.repo.name}`);
                    return !!repo && canWrite(repo);
                }
            )
        ) {
            dataTransfer.set(
                REPO_DRAG_MIME,
                new DataTransferItem(
                    JSON.stringify({
                        type: "files",
                        files: source.map((file) => {
                            const content = file as ContentNode;
                            return { repo: `${content.owner}/${content.repo.name}`, path: content.path };
                        }),
                    })
                )
            );
        }
    }

    async handleDrop(target: TreeNode | undefined, dataTransfer: DataTransfer, _token: CancellationToken): Promise<void> {
        try {
            const internalItem = dataTransfer.get(REPO_DRAG_MIME);
            if (internalItem) {
                const payload = JSON.parse(await internalItem.asString()) as DragPayload;
                if (payload.type === "repositories") {
                    if (target && !(target instanceof RepoNode)) {
                        return;
                    }
                    await store.reorderRepos(payload.repositories, target?.full_name);
                    setSortTypeContext(SortType.manual);
                    repoProvider.refresh();
                } else if (target) {
                    await moveFiles(payload.files, target);
                }
            } else if (target) {
                await addLocalFiles(target, dataTransfer);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            output?.error(`Drag and drop failed: ${message}`);
            await window.showErrorMessage(`Drag and drop failed: ${message}`);
        }
    }
}
