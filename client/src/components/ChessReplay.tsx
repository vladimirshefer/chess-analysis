import { Chess } from "chess.js";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FaAnglesLeft, FaChevronLeft, FaChevronRight, FaFileImport, FaTrashCan } from "react-icons/fa6";
import { GiPerspectiveDiceSixFacesRandom } from "react-icons/gi";
import { Link, useLocation } from "react-router-dom";
import { AnalyzerPageEnginePlan } from "../pages/AnalyzerPage/EnginePlan";
import {
  type ChessEngine,
  EngineEvaluationPriorities,
  type EngineEvaluationPriority,
  type EvaluationRequest,
  type FullMoveEvaluation,
  getChessEngine,
} from "../lib/chess-engine/ChessEngine.ts";
import { Analytics } from "../lib/Analytics.ts";
import { AnalysisPosition } from "../lib/AnalysisPosition.ts";
import { type GamePlayersInfo, type PlayerInfo } from "../lib/gameInfo";
import { type AbsoluteNumericEvaluation, START, START_FEN } from "../lib/evaluation";
import { classifyMoveMark, type MoveMark, type MoveMarkResult, MoveMarks } from "../lib/moveMarks";
import { GameAnalysisSummary } from "../lib/GameAnalysisSummary.ts";
import { OpeningsBook } from "../lib/OpeningsBook";
import EvaluationThermometer from "./EvaluationThermometer";
import { MoveLine } from "./MoveLine";
import RenderIcon from "./RenderIcon";
import ChessComLastGameSuggestionPane from "./ChessComLastGameSuggestionPane.tsx";
import GameAnalysisOverview from "./GameAnalysisOverview.tsx";
import GameHistogramPane from "./GameHistogramPane.tsx";
import { MoveList } from "../pages/AnalyzerPage/MoveList.tsx";
import { useLocalStorageNumericState } from "../lib/hooks/useLocalStorageNumericState.ts";
import { useThrottledValue } from "../lib/hooks/useThrottledValue.ts";
import { EnginePane } from "../pages/AnalyzerPage/EnginePane.tsx";
import { SettingsMenu } from "./SettingsMenu.tsx";
import { ExtendedChessBoard } from "./ExtendedChessBoard.tsx";
import { useQuery } from "@tanstack/react-query";
import { AnalysisGame } from "../lib/AnalysisGame.ts";
import { type GameTree, GameTreeUtils, type MoveNode } from "../lib/GameTree.ts";

export type DisplayEngineLine = AnalysisGame.DisplayEngineLine;
type NodeAnalysis = AnalysisGame.NodeAnalysis;

interface ScheduledTask {
  nodeId: string;
  fen: string;
  label: string;
  request: EvaluationRequest;
  priority: EngineEvaluationPriority;
}

interface AnalyzerLocationState {
  importedPgn?: string;
  initialBoardOrientation?: "white" | "black";
}

const ROOT_ANALYSIS_NODE_ID = AnalysisGame.ROOT_NODE_ID;
const PLAN_CAPTURE_SQUARE_STYLE = {
  backgroundColor: "rgba(220, 38, 38, 0.45)",
  boxShadow: "inset 0 0 0 3px rgba(185, 28, 28, 0.85)",
};

const ENGINE_DEPTH_STORAGE_KEY = "analyzer-engine-selected-depth";
const ANALYSIS_THROTTLE_MS = 300;

function ChessReplay() {
  const location = useLocation();
  const [originalPgn, setOriginalPgnState] = useState("");
  const [initialBoardOrientation, setInitialBoardOrientation] = useState<"white" | "black" | null>(null);
  const lastImportedRouteKeyRef = useRef<string | null>(null);

  useEffect(
    function loadImportedPgnFromRoute() {
      const locationState = location.state as AnalyzerLocationState | null;
      const importedPgn = locationState?.importedPgn?.trim();
      if (!importedPgn) return;
      if (lastImportedRouteKeyRef.current === location.key) return;

      lastImportedRouteKeyRef.current = location.key;
      history.pushState(null, "", `${location.pathname}${location.search}${location.hash}`);
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setInitialBoardOrientation(locationState?.initialBoardOrientation ?? null);
      setOriginalPgnState(importedPgn);
    },
    [location, location.key, location.pathname, location.search, location.state],
  );

  function setOriginalPgn(pgn: string) {
    setInitialBoardOrientation(null);
    setOriginalPgnState(pgn);
  }

  return (
    <ChessReplayImpl
      originalPgn={originalPgn}
      setOriginalPgn={setOriginalPgn}
      initialBoardOrientation={initialBoardOrientation}
    />
  );
}

export function ChessReplayImpl({
  originalPgn,
  setOriginalPgn: propSetOriginalPgn,
  initialBoardOrientation = null,
  shareUrl,
  savedAnalysis,
}: {
  originalPgn: string;
  setOriginalPgn?: (pgn: string) => void;
  initialBoardOrientation?: "white" | "black" | null;
  shareUrl?: string;
  /** Previously stored analysis by fen. Must be referentially stable, a change reloads the game. */
  savedAnalysis?: Record<string, NodeAnalysis>;
}) {
  const [currentOriginalPgn, setCurrentOriginalPgn] = useState(originalPgn);
  const [pgnInputText, setPgnInputText] = useState(originalPgn);
  const [sidePaneTab, setSidePaneTab] = useState<"overview" | "moveTree" | "pgn">("overview");
  const skipEvaluationRequestsRef = useRef(new Set<string>());

  useEffect(
    function syncOriginalPgn() {
      setCurrentOriginalPgn(originalPgn);
    },
    [originalPgn],
  );

  function setOriginalPgn(pgn: string) {
    setCurrentOriginalPgn(pgn);
    propSetOriginalPgn?.(pgn);
  }
  const [tree, setTree] = useState<GameTree>({ ...AnalysisGame.TREE_SEED });

  const [currentNodeId, setCurrentNodeId] = useState<string>(ROOT_ANALYSIS_NODE_ID);
  const [activeLineId, setActiveLineId] = useState<string>(ROOT_ANALYSIS_NODE_ID);
  const [positionAnalysisMap, setPositionAnalysisMap] = useState<Record<string, NodeAnalysis>>({});
  const [statusText, setStatusText] = useState("Welcome");
  const [boardOrientation, setBoardOrientation] = useState<"white" | "black">("white");
  const [playersInfo, setPlayersInfo] = useState<GamePlayersInfo | null>(null);
  const [showPlans, setShowPlans] = useState(false);
  const [selectedDepth, setSelectedDepth] = useLocalStorageNumericState(ENGINE_DEPTH_STORAGE_KEY, 12);
  const deepAnalysisDepth = Math.max(selectedDepth + 4, 22);
  const hasExistingAnalysis = tree[ROOT_ANALYSIS_NODE_ID].children.length > 0;
  const currentFen: string = useMemo(() => tree[currentNodeId]?.fen ?? START_FEN, [currentNodeId, tree]);

  const engineQuery = useQuery({
    queryKey: ["engine"],
    queryFn: async () => getChessEngine(),
  });

  const engine = useMemo(() => engineQuery.data as ChessEngine | undefined, [engineQuery.data]);

  const openingsBookQuery = useQuery({
    queryKey: ["openingsBook"],
    queryFn: async () => {
      await OpeningsBook.load();
      return true;
    },
  });

  const openingsReady = useMemo(() => !!openingsBookQuery.data, [openingsBookQuery.data]);

  useEffect(
    function syncPgnEditorText() {
      setPgnInputText(currentOriginalPgn);
    },
    [currentOriginalPgn],
  );

  useEffect(
    function loadPgnIntoTree() {
      const loadedGame = AnalysisGame.loadPgn(currentOriginalPgn);
      if (loadedGame.isInvalidPgn) {
        console.error("Invalid PGN", currentOriginalPgn);
      }

      setTree(loadedGame.tree);
      setPositionAnalysisMap({ ...loadedGame.positionAnalysisMap, ...savedAnalysis });
      skipEvaluationRequestsRef.current.clear();
      setCurrentNodeId(loadedGame.currentNodeId);
      setActiveLineId(loadedGame.activeLineId);
      setPlayersInfo(loadedGame.playersInfo);
      setBoardOrientation(initialBoardOrientation ?? "white");
      setStatusText(loadedGame.isInvalidPgn ? "Invalid PGN" : currentOriginalPgn ? "Game loaded" : "Welcome");
    },
    [initialBoardOrientation, currentOriginalPgn, savedAnalysis],
  );

  function goStart() {
    setCurrentNodeId(ROOT_ANALYSIS_NODE_ID);
  }

  const goBack = useCallback(() => {
    setCurrentNodeId((previous) => tree[previous]?.parentId ?? ROOT_ANALYSIS_NODE_ID);
  }, [tree]);

  const goForward = useCallback(() => {
    setCurrentNodeId((previous) => tree[previous]?.children?.[0] ?? previous);
  }, [tree]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (isEditableTarget(event.target)) return;
      if (event.key !== "ArrowLeft") return;
      goBack();
    }

    window.addEventListener("keydown", handleKeyDown);
    return function cleanup() {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [goBack]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (isEditableTarget(event.target)) return;
      if (event.key !== "ArrowRight") return;
      goForward();
    }

    window.addEventListener("keydown", handleKeyDown);
    return function cleanup() {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [goForward]);

  const activeLineNodeIds = useMemo(() => AnalysisGame.getLineNodeIds(activeLineId, tree), [activeLineId, tree]);

  const activeLineNodes: MoveNode[] = useMemo(() => {
    return activeLineNodeIds.map((id) => tree[id]);
  }, [activeLineNodeIds, tree]);

  const currentAnalysis: NodeAnalysis | undefined = useMemo(
    () => positionAnalysisMap[currentFen],
    [currentFen, positionAnalysisMap],
  );

  // Engine progress updates the map very often. Heavy derived views read it at most once per interval.
  const throttledAnalysisMap = useThrottledValue(positionAnalysisMap, ANALYSIS_THROTTLE_MS);

  const moveMarksMap: Record<string, MoveMarkResult> = useMemo(() => {
    if (!openingsReady) return {};
    return GameAnalysisSummary.buildMoveMarks(tree, throttledAnalysisMap);
  }, [openingsReady, throttledAnalysisMap, tree]);

  const lastBookOpeningName = useMemo(
    () => findClosestOpeningName(currentNodeId, tree, throttledAnalysisMap),
    [currentNodeId, throttledAnalysisMap, tree],
  );

  const currentMoveMark: MoveMarkResult = moveMarksMap[currentNodeId ?? ROOT_ANALYSIS_NODE_ID];

  const currentMoveSquares: { from: string; to: string } = useMemo(
    function buildCurrentMoveSquares() {
      const node = tree[currentNodeId];
      if (!node?.parentId) return null;

      const parent = tree[node.parentId];
      if (!parent) return null;

      return getMoveSquares(parent.fen, node.san);
    },
    [currentNodeId, tree],
  );

  // Depends on the mark value, not the mark object: marks are rebuilt on every analysis update.
  const currentMoveMarkValue = currentMoveMark?.mark;
  const moveMarksBySquare = useMemo<Record<string, MoveMark>>(() => {
    if (!currentMoveMarkValue || !currentMoveSquares?.to) return {};

    return {
      [currentMoveSquares.to]: currentMoveMarkValue,
    };
  }, [currentMoveMarkValue, currentMoveSquares]);

  const currentPositionGame: Chess = useMemo(() => new Chess(currentFen), [currentFen]);

  // A string key keeps the plan (and the board arrows) unchanged while engine ticks don't change the top line.
  const topLineUciKey = showPlans
    ? (currentAnalysis?.lines
        .find(function findTopLine(line) {
          return line.lineRank === 1;
        })
        ?.engineLineUci.join(" ") ?? "")
    : "";

  const planView: AnalyzerPageEnginePlan.PlanView = useMemo(
    function buildPlanView() {
      return AnalyzerPageEnginePlan.toPlanView(currentFen, topLineUciKey ? topLineUciKey.split(" ") : []);
    },
    [currentFen, topLineUciKey],
  );

  const boardSquareStyles = useMemo(
    function buildBoardSquareStyles() {
      const stylesBySquare: Record<string, Record<string, string | number>> = {};

      function mergeSquareStyle(square: string, style: Record<string, string | number>) {
        const current = stylesBySquare[square];
        if (!current) {
          stylesBySquare[square] = style;
          return;
        }

        const currentBoxShadow = typeof current.boxShadow === "string" ? current.boxShadow : "";
        const nextBoxShadow = typeof style.boxShadow === "string" ? style.boxShadow : "";
        const mergedBoxShadow =
          currentBoxShadow && nextBoxShadow
            ? `${currentBoxShadow}, ${nextBoxShadow}`
            : nextBoxShadow || currentBoxShadow || undefined;

        stylesBySquare[square] = {
          ...current,
          ...style,
          ...(mergedBoxShadow ? { boxShadow: mergedBoxShadow } : {}),
        };
      }

      planView.captureSquares.forEach(function applyCaptureSquareStyle(square) {
        mergeSquareStyle(square, PLAN_CAPTURE_SQUARE_STYLE);
      });

      return stylesBySquare;
    },
    [planView.captureSquares],
  );

  const canGoForward = useMemo(() => Boolean(tree[currentNodeId]?.children?.[0]), [currentNodeId, tree]);

  const displayedPlayersInfo = getDisplayedPlayersInfo(playersInfo, boardOrientation);
  const nextNodeIdToAnalyze = useMemo(
    function getNextNodeIdToAnalyze() {
      return (
        activeLineNodeIds.find((nodeId) => {
          const fen = tree[nodeId].fen;
          const positionAnalysis = positionAnalysisMap[fen];
          if (positionAnalysis?.source === "pgn" && positionAnalysis.isFinal) return false;
          return (positionAnalysis?.depth ?? -1) < selectedDepth || !(positionAnalysis?.isFinal ?? false);
        }) ?? null
      );
    },
    [activeLineNodeIds, positionAnalysisMap, selectedDepth, tree],
  );

  useEffect(
    function calculateActiveLineId() {
      if (activeLineNodeIds.includes(currentNodeId)) return;
      const newActiveLineIds = AnalysisGame.getLineNodeIds(currentNodeId, tree);
      setActiveLineId(newActiveLineIds[newActiveLineIds.length - 1]);
    },
    [currentNodeId, tree, activeLineId, activeLineNodeIds],
  );

  const nextNodeToAnalyze = useMemo(() => tree[nextNodeIdToAnalyze], [tree, nextNodeIdToAnalyze]);

  useEffect(() => {
    async function scheduleAnalysts() {
      if (!engine) return;
      if (!nextNodeToAnalyze) {
        setStatusText("Analysis complete");
        return;
      }

      const task = {
        nodeId: nextNodeToAnalyze.id,
        fen: nextNodeToAnalyze.fen,
        label: nextNodeToAnalyze.san,
        request: { minDepth: selectedDepth, linesAmount: 1 },
        priority: EngineEvaluationPriorities.BACKGROUND,
      };
      console.log("Evaluating", task.label, task.fen, task.request.minDepth);
      try {
        const finalEvaluation = await engine.evaluate(task.fen, task.request, task.priority, (update) => {
          syncSingleNodeAnalysis(task.fen, AnalysisPosition.toNodeAnalysis(task.fen, update, update.isFinal));
          setStatusText(`Analyzing ${task.label} (d${task.request.minDepth})...`);
        });
        syncSingleNodeAnalysis(task.fen, AnalysisPosition.toNodeAnalysis(task.fen, finalEvaluation, true));
      } catch (error) {
        setStatusText("Engine Error");
        console.error("Background analysis failed", error);
      }
    }
    void scheduleAnalysts();
  }, [engine, nextNodeToAnalyze, selectedDepth]);

  useEffect(
    function scheduleSkippedMoveAnalyses() {
      if (!engine) return;
      let isCancelled = false;

      activeLineNodeIds.forEach(function scheduleNode(nodeId) {
        const node = tree[nodeId];
        const nodeAnalysis = node ? positionAnalysisMap[node.fen] : undefined;
        if (!node || !nodeAnalysis?.isFinal || nodeAnalysis.depth < selectedDepth) return;

        const requestKey = `${node.fen}|${selectedDepth}`;
        if (skipEvaluationRequestsRef.current.has(requestKey)) return;
        skipEvaluationRequestsRef.current.add(requestKey);

        const skippedFen = AnalysisPosition.toSkippedMoveFen(node.fen);
        void engine
          .evaluate(skippedFen, { minDepth: selectedDepth, linesAmount: 1 }, EngineEvaluationPriorities.BACKGROUND)
          .then((result) => {
            if (isCancelled) return;
            setPositionAnalysisMap((previous) => {
              const currentAnalysis = previous[node.fen];
              if (!currentAnalysis || currentAnalysis.skipMoveEvaluation === result.evaluation) return previous;
              return {
                ...previous,
                [node.fen]: {
                  ...currentAnalysis,
                  skipMoveEvaluation: result.evaluation,
                },
              };
            });
          })
          .catch((error) => {
            if (!isCancelled) console.error("Skipped-move analysis failed", error);
          });
      });

      return function cancelSkippedMoveAnalyses() {
        isCancelled = true;
      };
    },
    [activeLineNodeIds, engine, positionAnalysisMap, selectedDepth, tree],
  );

  useEffect(
    function loadOpeningForVisibleAnalysis() {
      if (!openingsReady) return;

      const nodeId = activeLineNodeIds.find((nodeId) => {
        const node = tree[nodeId];
        if (!node?.parentId) return false;
        const movePathKey = GameTreeUtils.getPgnToPosition(nodeId, tree);
        if (!movePathKey) return false;
        return !positionAnalysisMap[node.fen]?.openingLookupDone;
      });
      if (!nodeId) return;

      const movePathKey = GameTreeUtils.getPgnToPosition(nodeId, tree);
      if (!movePathKey) return;

      const fen = tree[nodeId].fen;
      let isCancelled = false;

      void OpeningsBook.getOpeningBySanMoves(movePathKey.split(" ")).then(function applyOpening(opening) {
        if (isCancelled) return;
        syncSingleNodeAnalysis(fen, {
          ...(positionAnalysisMap[fen] ?? {
            fen,
            evaluation: 0,
            settledMaterialBalance: null,
            skipMoveEvaluation: null,
            depth: 0,
            lines: [],
            isFinal: false,
            source: "engine",
          }),
          opening: opening ?? null,
          openingLookupDone: true,
        });
      });

      return function cleanup() {
        isCancelled = true;
      };
    },
    [activeLineNodeIds, openingsReady, positionAnalysisMap, tree],
  );

  function syncSingleNodeAnalysis(fen: string, analysis: NodeAnalysis) {
    setPositionAnalysisMap((previous: Record<string, NodeAnalysis>): Record<string, NodeAnalysis> => {
      const currentAnalysisEntry = previous[fen];
      const preferredAnalysis = pickPreferredAnalysis(currentAnalysisEntry, analysis);
      if (areNodeAnalysesEqual(currentAnalysisEntry, preferredAnalysis)) return previous;
      return {
        ...previous,
        [fen]: preferredAnalysis,
      };
    });
  }

  function runDeepAnalysis() {
    if (!engine) return;
    const target = getSelectedAnalysisTarget(tree, currentNodeId, deepAnalysisDepth);
    if (!target) return;

    void engine
      .evaluate(target.fen, target.request, EngineEvaluationPriorities.IMMEDIATE, (update) => {
        syncSingleNodeAnalysis(target.fen, AnalysisPosition.toNodeAnalysis(target.fen, update, update.isFinal));
        setStatusText(`Analyzing ${target.label} (d${deepAnalysisDepth})...`);
      })
      .then((result) => {
        syncSingleNodeAnalysis(target.fen, AnalysisPosition.toNodeAnalysis(target.fen, result, true));
        setStatusText("Analysis Complete");
      })
      .catch((e) => {
        setStatusText("Engine Error");
        console.error("Engine Error", e);
      });
  }

  // Stable between engine ticks, so the memoized board is not re-rendered by them.
  const makeMove = useCallback(
    function makeMove(move: { from: string; to: string; promotion?: string }): { nodeId: string; fen: string } | null {
      const tempGame = new Chess(currentFen);

      try {
        const result = tempGame.move(move);
        if (!result) {
          console.log("Illegal move!", move);
          return null;
        }

        const nextFen = tempGame.fen();
        const nextNodeId = currentNodeId !== ROOT_ANALYSIS_NODE_ID ? `${currentNodeId}|${result.san}` : result.san;

        Analytics.trackEvent("move");

        if (!tree[nextNodeId]) {
          setTree((previous) =>
            GameTreeUtils.addNode(previous, currentNodeId, {
              id: nextNodeId,
              san: result.san,
              fen: nextFen,
              parentId: currentNodeId,
              children: [],
            }),
          );
        }

        setCurrentNodeId(nextNodeId);

        return {
          nodeId: nextNodeId,
          fen: nextFen,
        };
      } catch {
        return null;
      }
    },
    [currentFen, currentNodeId, tree],
  );

  async function applyEngineMove(line: DisplayEngineLine): Promise<void> {
    const suggestedMoveUci = line.suggestedMoveUci;
    const moveResult = makeMove({
      from: suggestedMoveUci.substring(0, 2),
      to: suggestedMoveUci.substring(2, 4),
      promotion: suggestedMoveUci[4] || "q",
    });
    if (!moveResult) return;

    const seededAnalysis = buildSeededNodeAnalysis(moveResult.fen, line, line.engineLineUci.slice(1));
    if (seededAnalysis) {
      syncSingleNodeAnalysis(moveResult.fen, seededAnalysis);
    }
  }

  function loadSample() {
    setOriginalPgn(
      "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Nb8 10. d4 Nbd7",
    );
  }

  function clearTree() {
    setOriginalPgn("");
  }

  return (
    <div className="flex flex-col lg:flex-row gap-4 p-4 max-w-7xl mx-auto bg-white shadow-lg border border-gray-100 min-h-175">
      <div className="flex-1 flex flex-col items-center gap-2">
        <div className="w-full">
          <PlayerCard info={displayedPlayersInfo.top} />
        </div>
        <div className="w-full max-w-180 flex rounded-md items-stretch border-8 border-gray-800 bg-gray-800">
          <EvaluationThermometer
            evaluation={currentAnalysis?.evaluation ?? null}
            settledMaterialBalance={currentAnalysis?.settledMaterialBalance}
            orientation={boardOrientation}
            className="w-6 self-stretch"
          />
          <div className="flex-1 min-w-0 shadow-2xl overflow-hidden">
            <ExtendedChessBoard
              id="AnalysisBoard"
              position={currentFen}
              boardOrientation={boardOrientation}
              animationDuration={300}
              customArrows={planView.arrows}
              customSquareStyles={boardSquareStyles}
              makeMove={makeMove}
              currentPositionGame={currentPositionGame}
              moveMarksBySquare={moveMarksBySquare}
            />
          </div>
        </div>
        <MoveLine
          activeLine={activeLineNodes.slice(1)}
          moveMarks={moveMarksMap}
          currentNodeId={currentNodeId}
          selectNode={setCurrentNodeId}
        />
        <div className="w-full">
          <PlayerCard info={displayedPlayersInfo.bottom} />
        </div>
      </div>

      <div className="w-full lg:w-md flex flex-col gap-4 shrink-0 lg:overflow-y-auto ">
        <div className="flex items-center gap-4 flex-wrap justify-center">
          <button
            onClick={goStart}
            className="inline-flex items-center justify-center p-4 bg-gray-100 hover:bg-gray-200 rounded font-bold"
          >
            <RenderIcon iconType={FaAnglesLeft} className={"text-sm"} />
          </button>
          <button
            onClick={goBack}
            className="inline-flex items-center justify-center p-4 bg-gray-100 hover:bg-gray-200 rounded font-bold"
          >
            <RenderIcon iconType={FaChevronLeft} className="text-sm" />
          </button>
          <button
            disabled={!canGoForward}
            onClick={goForward}
            className="inline-flex items-center justify-center p-4 bg-gray-100 hover:bg-gray-200 rounded font-bold disabled:opacity-30"
          >
            <RenderIcon iconType={FaChevronRight} className="text-sm" />
          </button>
          <SettingsMenu
            boardOrientation={boardOrientation}
            onRotate={() => setBoardOrientation((previous) => (previous === "white" ? "black" : "white"))}
            selectedDepth={selectedDepth}
            onSelectDepth={(depth) => {
              Analytics.trackEvent("engine_depth_selected");
              setSelectedDepth(depth);
            }}
            showPlans={showPlans}
            onToggleArrows={() => setShowPlans(!showPlans)}
            deepAnalysisDepth={deepAnalysisDepth}
            onRunDeepAnalysis={runDeepAnalysis}
            shareUrl={shareUrl}
            fen={currentFen}
          />
        </div>

        {hasExistingAnalysis && (
          <GameHistogramPane
            activeLine={activeLineNodes.slice(1)}
            positionEvaluations={throttledAnalysisMap}
            moveMarks={moveMarksMap}
            currentNodeId={currentNodeId}
            selectNode={(id) => setCurrentNodeId(id)}
            reviewAsWhite={boardOrientation === "white"}
          />
        )}

        <EnginePane
          currentAnalysis={currentAnalysis}
          statusText={statusText}
          applyLine={(line) => applyEngineMove(line)}
        />

        <div className="flex border-b border-gray-200">
          <SidePaneTabButton active={sidePaneTab === "overview"} onClick={() => setSidePaneTab("overview")}>
            Overview
          </SidePaneTabButton>
          <SidePaneTabButton active={sidePaneTab === "moveTree"} onClick={() => setSidePaneTab("moveTree")}>
            Move Tree
          </SidePaneTabButton>
          <SidePaneTabButton active={sidePaneTab === "pgn"} onClick={() => setSidePaneTab("pgn")}>
            PGN
          </SidePaneTabButton>
        </div>

        {sidePaneTab === "overview" &&
          (!hasExistingAnalysis ? (
            <ChessComLastGameSuggestionPane />
          ) : (
            <GameAnalysisOverview
              activeLine={activeLineNodes.slice(1)}
              positionEvaluations={throttledAnalysisMap}
              moveMarks={moveMarksMap}
            />
          ))}

        {sidePaneTab === "moveTree" && (
          <div className="flex-1 bg-gray-50 p-4 rounded-md border border-gray-200 flex flex-col overflow-hidden">
            <h3 className="font-bold text-gray-800 mb-4 flex justify-between items-center">
              <span className="flex items-center gap-2 min-w-0">
                <span className="shrink-0">Move Tree</span>
                {lastBookOpeningName && (
                  <span className="text-xs font-medium text-sky-700 truncate" title={lastBookOpeningName}>
                    {lastBookOpeningName}
                  </span>
                )}
              </span>
              <button
                onClick={clearTree}
                className="inline-flex items-center gap-1.5 text-[10px] text-red-500 hover:underline"
              >
                <RenderIcon iconType={FaTrashCan} className="text-[9px]" />
                <span>Clear Tree</span>
              </button>
            </h3>
            <MoveList
              visiblePath={activeLineNodes.slice(1)}
              tree={tree}
              currentNodeId={currentNodeId}
              positionAnalysisMap={throttledAnalysisMap}
              moveMarksMap={moveMarksMap}
              setCurrentNodeId={setCurrentNodeId}
            />
          </div>
        )}
        {sidePaneTab === "pgn" && (
          <div className="bg-gray-50 p-4 rounded-lg border border-gray-200">
            <div className="flex justify-between items-center mb-2">
              <h3 className="font-bold text-gray-800">PGN</h3>
              <div className="flex items-center gap-3">
                <button
                  onClick={loadSample}
                  className="inline-flex items-center gap-1.5 text-[10px] text-olive-600 font-bold hover:underline"
                >
                  <RenderIcon iconType={GiPerspectiveDiceSixFacesRandom} className="text-xs" />
                  <span>Sample</span>
                </button>
              </div>
            </div>
            <form
              onSubmit={function submitPgn(event) {
                event.preventDefault();
                setOriginalPgn(pgnInputText.trim());
              }}
              className="flex flex-col gap-2"
            >
              <textarea
                className="w-full h-32 p-2 text-xs font-mono border rounded outline-none bg-white"
                value={pgnInputText}
                onChange={(event) => {
                  setPgnInputText(event.target.value);
                }}
              />
              <button className="inline-flex items-center justify-center gap-2 py-2 bg-gray-800 text-white font-bold rounded text-sm hover:bg-black">
                <RenderIcon iconType={FaFileImport} className="text-sm" />
                <span>Import PGN</span>
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
}

function PlayerCard({ info }: { info: { side: "white" | "black"; player: PlayerInfo | null } }) {
  return (
    <div className="bg-gray-50 border border-gray-200 rounded-lg px-4 py-1 flex items-center justify-between gap-4">
      <div className={"flex items-center gap-2"}>
        <span className="text-sm font-bold text-gray-900">{info.player?.name ?? info?.side ?? "Unknown"}</span>
        {!!info.player?.rating && (
          <span className="text-sm font-mono font-bold text-gray-500">({info.player.rating})</span>
        )}
      </div>
    </div>
  );
}

function SidePaneTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-4 py-2 text-sm font-bold border-b-2 -mb-px ${
        active ? "border-gray-800 text-gray-900" : "border-transparent text-gray-500 hover:text-gray-800"
      }`}
    >
      {children}
    </button>
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;

  const tagName = target.tagName.toLowerCase();
  if (tagName === "input" || tagName === "textarea" || tagName === "select") return true;
  if (target.isContentEditable) return true;

  return Boolean(target.closest('[contenteditable="true"]'));
}

function getDisplayedPlayersInfo(
  playersInfo: GamePlayersInfo | null,
  orientation: "white" | "black",
): {
  top: { side: "white" | "black"; player: PlayerInfo | null };
  bottom: { side: "white" | "black"; player: PlayerInfo | null };
} {
  if (orientation === "black") {
    return {
      top: { side: "white", player: playersInfo?.white ?? null },
      bottom: { side: "black", player: playersInfo?.black ?? null },
    };
  }

  return {
    top: { side: "black", player: playersInfo?.black ?? null },
    bottom: { side: "white", player: playersInfo?.white ?? null },
  };
}

function getSelectedAnalysisTarget(
  tree: GameTree,
  currentNodeId: string | null,
  deepAnalysisDepth: number,
): ScheduledTask | null {
  if (!currentNodeId) return null;
  const node = tree[currentNodeId];
  if (!node) return null;

  return {
    nodeId: node.id,
    fen: node.fen,
    label: node.san,
    request: { minDepth: deepAnalysisDepth, linesAmount: 3 },
    priority: EngineEvaluationPriorities.IMMEDIATE,
  };
}

function buildSeededNodeAnalysis(
  childFen: string,
  line: DisplayEngineLine,
  lineNextMovesUci: string[],
): NodeAnalysis | null {
  const childLines =
    lineNextMovesUci.length > 0
      ? toSeededDisplayLines(
          lineNextMovesUci,
          line.evaluation,
          line.depth - 1,
          AnalysisPosition.uciToSanLine(lineNextMovesUci.join(" "), childFen),
        )
      : [];

  return {
    fen: childFen,
    evaluation: line.evaluation,
    depth: line.depth - 1,
    lines: childLines,
    settledMaterialBalance: null,
    skipMoveEvaluation: null,
    isFinal: false,
    source: "engine",
  };
}

function toSeededDisplayLines(
  lineNextMovesUci: string[],
  score: AbsoluteNumericEvaluation,
  depth: number,
  lineNextMovesSan: string[],
): DisplayEngineLine[] {
  if (lineNextMovesSan.length === 0) return [];

  return [
    {
      suggestedMove: lineNextMovesSan[0],
      suggestedMoveUci: lineNextMovesUci[0],
      engineLineUci: lineNextMovesUci,
      engineLine: lineNextMovesSan.join(" "),
      evaluation: score,
      depth: depth,
      lineRank: 1,
    },
  ];
}

function getMoveSquares(baseFen: string, san: string): { from: string; to: string } | null {
  const tempGame = new Chess(baseFen === START ? undefined : baseFen);

  try {
    const move = tempGame.move(san);
    if (!move) return null;
    return { from: move.from, to: move.to };
  } catch {
    return null;
  }
}

function findClosestOpeningName(
  startNodeId: string,
  tree: GameTree,
  analysisByFen: Record<string, NodeAnalysis>,
): string | null {
  let nodeId: string | null = startNodeId;

  while (nodeId) {
    const nodeAnalysis = analysisByFen[tree[nodeId].fen];
    if (nodeAnalysis?.opening?.name) return nodeAnalysis.opening.name;
    nodeId = tree[nodeId]?.parentId ?? null;
  }

  return null;
}

function areNodeAnalysesEqual(left?: NodeAnalysis, right?: NodeAnalysis): boolean {
  if (left === right) return true;
  if (!left || !right) return !left && !right;

  return (
    left.fen === right.fen &&
    left.evaluation === right.evaluation &&
    left.settledMaterialBalance === right.settledMaterialBalance &&
    left.skipMoveEvaluation === right.skipMoveEvaluation &&
    left.depth === right.depth &&
    left.isFinal === right.isFinal &&
    left.source === right.source &&
    left.openingLookupDone === right.openingLookupDone &&
    areOpeningsEqual(left.opening, right.opening) &&
    areDisplayLinesEqual(left.lines, right.lines)
  );
}

function areOpeningsEqual(left?: OpeningsBook.Opening | null, right?: OpeningsBook.Opening | null): boolean {
  if (left === right) return true;
  if (!left || !right) return !left && !right;

  return left.name === right.name && left.pgn === right.pgn && left.plyCount === right.plyCount;
}

function areDisplayLinesEqual(left: DisplayEngineLine[], right: DisplayEngineLine[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;

  for (let index = 0; index < left.length; index += 1) {
    const leftLine = left[index];
    const rightLine = right[index];
    if (
      leftLine.suggestedMove !== rightLine.suggestedMove ||
      leftLine.suggestedMoveUci !== rightLine.suggestedMoveUci ||
      leftLine.engineLineUci.join(" ") !== rightLine.engineLineUci.join(" ") ||
      leftLine.engineLine !== rightLine.engineLine ||
      leftLine.evaluation !== rightLine.evaluation ||
      leftLine.depth !== rightLine.depth ||
      leftLine.lineRank !== rightLine.lineRank
    ) {
      return false;
    }
  }

  return true;
}

function pickPreferredAnalysis(currentAnalysis: NodeAnalysis | undefined, nextAnalysis: NodeAnalysis): NodeAnalysis {
  const mergedNextAnalysis = preserveSkipMoveEvaluation(
    currentAnalysis,
    preserveOpeningLookup(currentAnalysis, mergeNodeAnalysisLines(currentAnalysis, nextAnalysis)),
  );
  if (!currentAnalysis) return nextAnalysis;
  if (mergedNextAnalysis.depth < currentAnalysis.depth) return currentAnalysis;
  if (mergedNextAnalysis.lines.length < currentAnalysis.lines.length) return currentAnalysis;
  if (!mergedNextAnalysis.isFinal && currentAnalysis.isFinal) return currentAnalysis;
  return mergedNextAnalysis;
}

function preserveSkipMoveEvaluation(
  currentAnalysis: NodeAnalysis | undefined,
  nextAnalysis: NodeAnalysis,
): NodeAnalysis {
  if (!currentAnalysis || nextAnalysis.skipMoveEvaluation !== null) return nextAnalysis;

  return {
    ...nextAnalysis,
    skipMoveEvaluation: currentAnalysis.skipMoveEvaluation,
  };
}

function preserveOpeningLookup(currentAnalysis: NodeAnalysis | undefined, nextAnalysis: NodeAnalysis): NodeAnalysis {
  if (!currentAnalysis) return nextAnalysis;
  if (!currentAnalysis.openingLookupDone) return nextAnalysis;
  if (nextAnalysis.openingLookupDone) return nextAnalysis;

  return {
    ...nextAnalysis,
    opening: currentAnalysis.opening ?? null,
    openingLookupDone: true,
  };
}

function mergeNodeAnalysisLines(currentAnalysis: NodeAnalysis | undefined, nextAnalysis: NodeAnalysis): NodeAnalysis {
  if (!currentAnalysis) return nextAnalysis;
  if (currentAnalysis.fen !== nextAnalysis.fen) return nextAnalysis;
  if (nextAnalysis.lines.length >= currentAnalysis.lines.length) return nextAnalysis;

  const mergedByMultiPv = new Map<number, DisplayEngineLine>();
  nextAnalysis.lines.forEach(function addNext(line) {
    mergedByMultiPv.set(line.lineRank, line);
  });
  currentAnalysis.lines.forEach(function addMissing(line) {
    if (!mergedByMultiPv.has(line.lineRank)) mergedByMultiPv.set(line.lineRank, line);
  });

  return {
    ...nextAnalysis,
    lines: [...mergedByMultiPv.values()].sort(function sortByMultiPv(left, right) {
      return left.lineRank - right.lineRank;
    }),
  };
}

export default ChessReplay;
