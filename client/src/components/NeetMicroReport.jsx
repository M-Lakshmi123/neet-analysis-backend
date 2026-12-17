import React, { useState, useEffect, useMemo } from 'react';
import { buildQueryParams, API_URL } from '../utils/apiHelper';
import LoadingTimer from './LoadingTimer';
import ExcelJS from 'exceljs';
import { saveAs } from 'file-saver';
import Modal from './Modal';
import { logActivity } from '../utils/activityLogger';
import { useAuth } from './auth/AuthProvider';
import { FileSpreadsheet, ClipboardList, Download, RefreshCw } from 'lucide-react';

// Helper to sanitize filenames while keeping readable characters
const sanitizeFileName = (name, fallback = 'Report') => {
    const cleaned = String(name || fallback).replace(/[<>:"/\\|?*]+/g, '_').trim();
    return cleaned || fallback;
};

// Helper to sanitize Excel worksheet names (max 31 chars, no []:*?/\ )
const sanitizeSheetName = (name, fallback = 'Sheet') => {
    const cleaned = String(name || fallback).replace(/[\[\]:*?\/\\]/g, '_').trim();
    return (cleaned || fallback).slice(0, 31);
};

// Build exact carbon-copy NEET(Micro) worksheet matching Count Template.xls
const populateNeetMicroSheet = (worksheet, testData) => {
    const students = testData.students || [];

    // Exact column widths & hidden columns from Count Template.xls (44 cols: A..AR)
    const colWidths = [
        10.0, 32.57, 11.57, 11.57, 30.86, 7.71, 6.29, 6.29, 6.29, 6.29, 6.29, 6.29,
        6.29, 6.29, 6.43, 6.43, 6.43, 6.14, 6.43, 6.43,
        6.29, 6.29, 6.43, 6.43, 6.43, 6.43, 6.43, 6.43,
        6.29, 6.29, 6.29, 6.29, 6.29, 6.29, 6.29, 6.29,
        6.29, 6.29, 6.29, 6.29, 6.29, 6.29, 6.29, 6.29
    ];
    const hiddenCols = new Set([4, 8, 16, 24, 32, 40]); // D, H, P, X, AF, AN (1-based)

    for (let c = 1; c <= 44; c++) {
        const col = worksheet.getColumn(c);
        col.width = colWidths[c - 1];
        if (hiddenCols.has(c)) col.hidden = true;
    }

    // Exact row heights
    worksheet.getRow(1).height = 38.25;
    worksheet.getRow(2).height = 17.25;
    worksheet.getRow(3).height = 29.45;
    worksheet.getRow(4).height = 15.0;
    worksheet.getRow(5).height = 15.75;

    // Row 1: Sri Chaitanya Educational Institutions (merged A1:AR1)
    worksheet.mergeCells(1, 1, 1, 44);
    const r1Cell = worksheet.getCell(1, 1);
    r1Cell.value = '        Sri Chaitanya Educational Institutions';
    r1Cell.font = { name: 'Impact', size: 22, bold: false, color: { argb: 'FFFF0000' } };
    r1Cell.alignment = { horizontal: 'center', vertical: 'middle' };

    // Row 2: INDIA (merged A2:AR2, bottom medium teal border #33CCCC)
    worksheet.mergeCells(2, 1, 2, 44);
    for (let c = 1; c <= 44; c++) {
        const cell = worksheet.getCell(2, c);
        cell.font = { name: 'Tw Cen MT', size: 13, bold: true, color: { argb: 'FF000000' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = { bottom: { style: 'medium', color: { argb: 'FF33CCCC' } } };
    }
    worksheet.getCell(2, 1).value = 'INDIA';

    // Row 3: Test Heading (merged A3:AR3)
    worksheet.mergeCells(3, 1, 3, 44);
    const r3Cell = worksheet.getCell(3, 1);
    r3Cell.value = testData.microHeading || testData.test;
    r3Cell.font = { name: 'Franklin Gothic Book', size: 18, bold: true, color: { argb: 'FF000000' } };
    r3Cell.alignment = { horizontal: 'center', vertical: 'middle' };

    // Header Borders (#333399)
    const hdrBorderTopRow = {
        top: { style: 'thin', color: { argb: 'FF333399' } },
        bottom: { style: 'thin', color: { argb: 'FF333399' } },
        left: { style: 'thin', color: { argb: 'FF333399' } },
        right: { style: 'thin', color: { argb: 'FF333399' } }
    };
    const hdrBorderBotRow = {
        top: { style: 'thin', color: { argb: 'FF333399' } },
        bottom: { style: 'medium', color: { argb: 'FF333399' } },
        left: { style: 'thin', color: { argb: 'FF333399' } },
        right: { style: 'thin', color: { argb: 'FF333399' } }
    };

    const cyanFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCCFFFF' } };
    const purpleFont = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF800080' } };

    // Set Row 4 & Row 5 labels
    const row4Labels = {
        1: 'ID_NO',
        2: 'Name of the Student',
        3: 'Sec',
        5: 'CAMPUS NAME',
        6: 'TOT',
        7: '%',
        9: 'AIR\nRANK',
        10: 'State\nRANK',
        11: 'Camp\nRANK',
        12: 'Sec\nRANK',
        13: 'BOT',
        14: 'BOT\nRANK',
        15: '%',
        17: 'Bot_Qs',
        21: 'ZOO',
        22: 'ZOO\nRANK',
        23: '%',
        25: 'Zoo_Qs',
        29: 'PHY',
        30: 'PHY\nRANK',
        31: '%',
        33: 'Phy_Qs',
        37: 'CHE',
        38: 'CHE\nRANK',
        39: '%',
        41: 'Che_Qs'
    };

    const row5Labels = {
        6: 720,
        13: 180,
        17: 'W', 18: 'W_Qs', 19: 'U', 20: 'U_Qs',
        21: 180,
        25: 'W', 26: 'W_Qs', 27: 'U', 28: 'U_Qs',
        29: 180,
        33: 'W', 34: 'W_Qs', 35: 'U', 36: 'U_Qs',
        37: 180,
        41: 'W', 42: 'W_Qs', 43: 'U', 44: 'U_Qs'
    };

    const qsGroupCols = new Set([17, 18, 19, 20, 25, 26, 27, 28, 33, 34, 35, 36, 41, 42, 43, 44]);

    for (let c = 1; c <= 44; c++) {
        const c4 = worksheet.getCell(4, c);
        const c5 = worksheet.getCell(5, c);

        if (row4Labels[c] !== undefined) c4.value = row4Labels[c];
        if (row5Labels[c] !== undefined) c5.value = row5Labels[c];

        if (qsGroupCols.has(c)) {
            // Row 4: Pale Yellow #FFFF99 bg, Dark Blue #003366 font
            c4.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF99' } };
            c4.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF003366' } };
            c4.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
            c4.border = hdrBorderTopRow;

            // Row 5: W/W_Qs -> #0066CC bg; U/U_Qs -> #993300 bg
            const mod = (c - 17) % 8;
            const isW = mod === 0 || mod === 1;
            const isListCol = mod === 1 || mod === 3;
            c5.fill = {
                type: 'pattern',
                pattern: 'solid',
                fgColor: { argb: isW ? 'FF0066CC' : 'FF993300' }
            };
            c5.font = {
                name: 'Arial',
                size: 9,
                bold: true,
                color: { argb: isListCol ? 'FFFFFF00' : 'FFFFFF99' }
            };
            c5.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
            c5.border = {
                ...hdrBorderBotRow,
                ...(c === 44 ? { right: { style: 'medium', color: { argb: 'FF333399' } } } : {})
            };
        } else {
            c4.fill = cyanFill;
            c4.font = purpleFont;
            c4.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
            c4.border = hdrBorderTopRow;

            c5.fill = cyanFill;
            c5.font = purpleFont;
            c5.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
            c5.border = hdrBorderBotRow;
        }
    }

    // Exact Header Merges from Count Template.xls
    const verticalMergeCols = [1, 2, 3, 5, 7, 9, 10, 11, 12, 14, 15, 22, 23, 30, 31, 38, 39];
    verticalMergeCols.forEach(c => worksheet.mergeCells(4, c, 5, c));
    [17, 25, 33, 41].forEach(c => worksheet.mergeCells(4, c, 4, c + 3));

    // Data rows starting at Row 6
    const orangeThin = { style: 'thin', color: { argb: 'FFFF6600' } };
    const orangeMed = { style: 'medium', color: { argb: 'FFFF6600' } };
    const orangeDash = { style: 'dashed', color: { argb: 'FFFF6600' } };
    const orangeThick = { style: 'thick', color: { argb: 'FFFF6600' } };
    const blueThin = { style: 'thin', color: { argb: 'FF333399' } };

    students.forEach((s, idx) => {
        const r = 6 + idx;
        const row = worksheet.getRow(r);
        row.height = 18.0;

        const rowValues = {
            1: /^\d+$/.test(String(s.idNo)) ? Number(s.idNo) : s.idNo,
            2: s.name,
            3: s.sec || 'NA',
            4: s.mode || 'OFFLINE',
            5: s.campus,
            6: s.tot,
            7: s.totPct,
            9: s.airRank || '',
            10: s.stateRank,
            11: s.campRank,
            12: s.secRank,
            13: s.bot,
            14: s.botRank || '',
            15: s.botPct,
            17: s.botWCount,
            18: s.botWQs === '0' ? 0 : s.botWQs,
            19: s.botUCount,
            20: s.botUQs === '0' ? 0 : s.botUQs,
            21: s.zoo,
            22: s.zooRank || '',
            23: s.zooPct,
            25: s.zooWCount,
            26: s.zooWQs === '0' ? 0 : s.zooWQs,
            27: s.zooUCount,
            28: s.zooUQs === '0' ? 0 : s.zooUQs,
            29: s.phy,
            30: s.phyRank || '',
            31: s.phyPct,
            33: s.phyWCount,
            34: s.phyWQs === '0' ? 0 : s.phyWQs,
            35: s.phyUCount,
            36: s.phyUQs === '0' ? 0 : s.phyUQs,
            37: s.che,
            38: s.cheRank || '',
            39: s.chePct,
            41: s.cheWCount,
            42: s.cheWQs === '0' ? 0 : s.cheWQs,
            43: s.cheUCount,
            44: s.cheUQs === '0' ? 0 : s.cheUQs
        };

        for (let c = 1; c <= 44; c++) {
            const cell = row.getCell(c);
            if (rowValues[c] !== undefined) cell.value = rowValues[c];

            if (c === 1) {
                cell.font = { name: 'Arial', size: 10, color: { argb: 'FF000000' } };
                cell.alignment = { horizontal: 'right', vertical: 'middle' };
                cell.border = { left: orangeMed, bottom: orangeThin, right: orangeThin };
            } else if (c === 2) {
                cell.font = { name: 'Arial', size: 9, color: { argb: 'FF000000' } };
                cell.alignment = { horizontal: 'left', vertical: 'middle' };
                cell.border = { left: orangeThin, bottom: orangeThin, right: orangeThin };
            } else if (c === 3 || c === 4) {
                cell.font = { name: 'Arial', size: 8, color: { argb: 'FF000000' } };
                cell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
                if (c === 3) cell.border = { left: orangeThin, bottom: orangeThin, right: orangeThin };
            } else if (c === 5) {
                cell.font = { name: 'Arial', size: 9, color: { argb: 'FF000000' } };
                cell.alignment = { horizontal: 'left', vertical: 'middle' };
                cell.border = { bottom: orangeThin, right: orangeThin };
            } else if (c === 6) {
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE4DFEC' } };
                cell.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FFFF0000' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.border = { left: orangeThin, bottom: orangeThin, right: orangeThin };
            } else if (c === 7 || c === 8) {
                cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF0000FF' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.numFmt = '0.00';
                cell.border = { left: orangeDash, bottom: orangeDash, right: orangeDash };
            } else if (c === 9) {
                cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF0000FF' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.border = { top: orangeDash, left: orangeDash, bottom: orangeDash, right: orangeDash };
            } else if (c === 10) {
                cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF008000' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.border = { top: orangeDash, left: orangeDash, bottom: orangeDash, right: orangeDash };
            } else if (c === 11 || c === 12) {
                cell.font = { name: 'Arial', size: 10, color: { argb: 'FF000000' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.border = {
                    top: orangeDash,
                    left: orangeDash,
                    bottom: orangeDash,
                    right: c === 12 ? orangeThick : orangeDash
                };
            } else if ([13, 21, 29, 37].includes(c)) {
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFCC99' } };
                cell.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FF000000' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.border = { top: orangeDash, left: orangeThick, bottom: orangeDash, right: orangeDash };
            } else if ([14, 22, 30, 38].includes(c)) {
                cell.font = { name: 'Arial', size: 11, color: { argb: 'FF000000' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.border = { top: orangeDash, left: orangeDash, bottom: orangeDash, right: orangeDash };
            } else if ([15, 23, 31, 39].includes(c)) {
                cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFF0000' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.numFmt = '0.00';
                cell.border = { left: orangeDash, bottom: orangeDash, right: orangeDash };
            } else if ([16, 24, 32, 40].includes(c)) {
                cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFF0000' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.numFmt = '0.00';
            } else if (qsGroupCols.has(c)) {
                cell.font = { name: 'Franklin Gothic Book', size: 9, bold: true, color: { argb: 'FF0066CC' } };
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.border = { left: blueThin, bottom: blueThin, right: blueThin };
            }
        }
    });
};

// Build exact carbon-copy Image-Based Summary worksheet matching count template.jpeg
const populateImageSummarySheet = (worksheet, testData) => {
    const summary = testData.imageSummary || { totalStudents: 0, subjects: {}, campuses: [] };
    const subjectMeta = [
        { key: 'BOTANY', label: 'BOTANY', fill: 'FF006666' },
        { key: 'ZOOLOGY', label: 'ZOOLOGY', fill: 'FF993333' },
        { key: 'PHYSICS', label: 'PHYSICS', fill: 'FF5F497A' },
        { key: 'CHEMISTRY', label: 'CHEMISTRY', fill: 'FF366092' }
    ];

    // Determine active columns per subject (ensure at least 1 col per subject so merge never fails)
    const subjectCols = subjectMeta.map(sm => {
        const list = summary.subjects?.[sm.key] || [];
        return { ...sm, questions: list };
    });

    const totalQCols = subjectCols.reduce((acc, s) => acc + Math.max(1, s.questions.length), 0);
    const totalCols = 2 + totalQCols;

    worksheet.getColumn(1).width = 34;
    worksheet.getColumn(2).width = 10;
    for (let c = 3; c <= totalCols; c++) {
        worksheet.getColumn(c).width = 6.5;
    }

    worksheet.getRow(1).height = 24;
    worksheet.getRow(2).height = 22;
    worksheet.getRow(3).height = 22;

    const thinGreyBorder = {
        top: { style: 'thin', color: { argb: 'FFD9D9D9' } },
        bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } },
        left: { style: 'thin', color: { argb: 'FFD9D9D9' } },
        right: { style: 'thin', color: { argb: 'FFD9D9D9' } }
    };
    const sectionDividerRight = { style: 'medium', color: { argb: 'FF7030A0' } };

    // Row 1 Col A & B
    const r1c1 = worksheet.getCell(1, 1);
    r1c1.value = testData.imageHeading || testData.test;
    r1c1.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFE26B0A' } };
    r1c1.alignment = { horizontal: 'center', vertical: 'middle' };
    r1c1.border = thinGreyBorder;

    const r1c2 = worksheet.getCell(1, 2);
    r1c2.value = 'NTEN';
    r1c2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } };
    r1c2.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    r1c2.alignment = { horizontal: 'center', vertical: 'middle' };
    r1c2.border = { ...thinGreyBorder, right: sectionDividerRight };

    // Row 2 Col A & B
    const r2c1 = worksheet.getCell(2, 1);
    r2c1.value = 'WRONG & UNATTEMPTED_TOPPERS';
    r2c1.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFF0000' } };
    r2c1.alignment = { horizontal: 'center', vertical: 'middle' };
    r2c1.border = thinGreyBorder;

    const r2c2 = worksheet.getCell(2, 2);
    r2c2.value = summary.totalStudents || 0;
    r2c2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7030A0' } };
    r2c2.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFF99' } };
    r2c2.alignment = { horizontal: 'center', vertical: 'middle' };
    r2c2.border = { ...thinGreyBorder, right: sectionDividerRight };

    // Row 3 Col A & B
    const headerSubFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
    const r3c1 = worksheet.getCell(3, 1);
    r3c1.value = 'CAMPUS';
    r3c1.fill = headerSubFill;
    r3c1.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
    r3c1.alignment = { horizontal: 'left', vertical: 'middle' };
    r3c1.border = thinGreyBorder;

    const r3c2 = worksheet.getCell(3, 2);
    r3c2.value = 'COUNT';
    r3c2.fill = headerSubFill;
    r3c2.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
    r3c2.alignment = { horizontal: 'center', vertical: 'middle' };
    r3c2.border = { ...thinGreyBorder, right: sectionDividerRight };

    // Populate Subject Headers (Row 1), Total Q Counts (Row 2), and Q Labels (Row 3)
    const dividerCols = new Set([2]);
    let cursor = 3;
    const flatQuestions = [];

    subjectCols.forEach(sc => {
        const span = Math.max(1, sc.questions.length);
        const startC = cursor;
        const endC = cursor + span - 1;
        dividerCols.add(endC);

        if (span > 1) {
            worksheet.mergeCells(1, startC, 1, endC);
        }
        for (let c = startC; c <= endC; c++) {
            const c1 = worksheet.getCell(1, c);
            c1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: sc.fill } };
            c1.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
            c1.alignment = { horizontal: 'center', vertical: 'middle' };
            c1.border = { ...thinGreyBorder, ...(c === endC ? { right: sectionDividerRight } : {}) };
        }
        worksheet.getCell(1, startC).value = sc.label;

        for (let i = 0; i < span; i++) {
            const c = startC + i;
            const qObj = sc.questions[i] || { label: '-', totalCount: 0 };
            flatQuestions.push({ ...qObj, colIdx: c, isEnd: c === endC });

            const c2 = worksheet.getCell(2, c);
            c2.value = qObj.totalCount;
            c2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF006666' } };
            c2.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
            c2.alignment = { horizontal: 'center', vertical: 'middle' };
            c2.border = { ...thinGreyBorder, ...(c === endC ? { right: sectionDividerRight } : {}) };

            const c3 = worksheet.getCell(3, c);
            c3.value = qObj.label;
            c3.fill = headerSubFill;
            c3.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF000000' } };
            c3.alignment = { horizontal: 'center', vertical: 'middle' };
            c3.border = { ...thinGreyBorder, ...(c === endC ? { right: sectionDividerRight } : {}) };
        }

        cursor += span;
    });

    // Data rows (Row 4+)
    (summary.campuses || []).forEach((camp, idx) => {
        const r = 4 + idx;
        const row = worksheet.getRow(r);
        row.height = 19;

        const cA = row.getCell(1);
        cA.value = camp.campus;
        cA.font = { name: 'Calibri', size: 10, bold: false, color: { argb: 'FF000000' } };
        cA.alignment = { horizontal: 'left', vertical: 'middle' };
        cA.border = thinGreyBorder;

        const cB = row.getCell(2);
        cB.value = camp.studentCount;
        cB.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
        cB.alignment = { horizontal: 'center', vertical: 'middle' };
        cB.border = { ...thinGreyBorder, right: sectionDividerRight };

        flatQuestions.forEach(fq => {
            const val = fq.label !== '-' ? (camp.counts?.[fq.label] ?? 0) : 0;
            const cell = row.getCell(fq.colIdx);
            cell.value = val;
            cell.font = {
                name: 'Calibri',
                size: 10,
                bold: val > 0,
                color: { argb: val > 0 ? 'FF000000' : 'FFD9D9D9' }
            };
            cell.alignment = { horizontal: 'center', vertical: 'middle' };
            cell.border = {
                ...thinGreyBorder,
                ...(fq.isEnd ? { right: sectionDividerRight } : {})
            };
        });
    });
};

const NeetMicroReport = ({ filters }) => {
    const { userData } = useAuth();
    const [testsData, setTestsData] = useState([]);
    const [activeTab, setActiveTab] = useState('excel'); // 'excel' | 'image'
    const [selectedTestIdx, setSelectedTestIdx] = useState(0);
    const [minTot, setMinTot] = useState(''); // '' = All, or numeric threshold e.g. '600'
    const [loading, setLoading] = useState(false);
    const [modal, setModal] = useState({ isOpen: false, type: 'info', title: '', message: '' });

    const fetchData = async (overrideMinTot = minTot) => {
        if (!filters.test || filters.test.length === 0) {
            setModal({
                isOpen: true,
                type: 'info',
                title: 'Select Test',
                message: 'Please select at least one test from the filters to generate the NEET(Micro) report.'
            });
            return;
        }

        setLoading(true);
        try {
            const params = buildQueryParams(filters);
            if (overrideMinTot !== '' && overrideMinTot !== null && !isNaN(Number(overrideMinTot))) {
                params.append('minTot', String(overrideMinTot).trim());
            }
            const response = await fetch(`${API_URL}/api/erp/neet-micro?${params.toString()}`);
            if (!response.ok) throw new Error('Failed to fetch NEET(Micro) report data');
            const result = await response.json();
            const tests = Array.isArray(result.tests) ? result.tests : [];
            setTestsData(tests);
            setSelectedTestIdx(0);
            if (tests.length > 0) {
                logActivity(userData, 'Generated NEET(Micro) Report', {
                    tests: tests.map(t => t.test),
                    totalStudents: tests.reduce((s, t) => s + (t.totalStudents || 0), 0)
                });
            }
        } catch (err) {
            console.error(err);
            setModal({
                isOpen: true,
                type: 'danger',
                title: 'Error',
                message: err.message
            });
        } finally {
            setLoading(false);
        }
    };

    // Auto-fetch whenever filters or TOT threshold change and at least one test is selected
    useEffect(() => {
        if (filters.test && filters.test.length > 0) {
            fetchData(minTot);
        } else {
            setTestsData([]);
            setSelectedTestIdx(0);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [JSON.stringify(filters), minTot]);

    const activeTest = useMemo(() => {
        if (testsData.length === 0) return null;
        return testsData[selectedTestIdx] || testsData[0];
    }, [testsData, selectedTestIdx]);

    const downloadExcelBased = async () => {
        if (testsData.length === 0) return;
        const workbook = new ExcelJS.Workbook();
        const usedNames = new Set();

        testsData.forEach((tData, idx) => {
            let baseName = testsData.length === 1 ? 'NEET(Micro)' : sanitizeSheetName(tData.test || `Test_${idx + 1}`);
            let sheetName = baseName;
            let suffix = 1;
            while (usedNames.has(sheetName)) {
                sheetName = sanitizeSheetName(`${baseName.slice(0, 27)}_${suffix++}`);
            }
            usedNames.add(sheetName);
            const ws = workbook.addWorksheet(sheetName);
            populateNeetMicroSheet(ws, tData);
        });

        const buffer = await workbook.xlsx.writeBuffer();
        const primary = testsData[0];
        const baseHeading = primary.customBase || primary.customHeading || `${primary.examDate ? primary.examDate + '_' : ''}${primary.stream ? primary.stream + '_' : ''}${primary.test}`;
        const filePrefix = testsData.length === 1
            ? sanitizeFileName(baseHeading)
            : sanitizeFileName(`${baseHeading}_plus_${testsData.length - 1}_tests`);
        const fileName = `${filePrefix}_NEET(Micro).xlsx`;
        saveAs(new Blob([buffer]), fileName);
        logActivity(userData, 'Exported NEET(Micro) Excel', { file: fileName });
    };

    const downloadImageBased = async () => {
        if (testsData.length === 0) return;
        const workbook = new ExcelJS.Workbook();
        const usedNames = new Set();

        testsData.forEach((tData, idx) => {
            let baseName = testsData.length === 1 ? 'W&U_Toppers' : sanitizeSheetName(tData.test || `Test_${idx + 1}`);
            let sheetName = baseName;
            let suffix = 1;
            while (usedNames.has(sheetName)) {
                sheetName = sanitizeSheetName(`${baseName.slice(0, 27)}_${suffix++}`);
            }
            usedNames.add(sheetName);
            const ws = workbook.addWorksheet(sheetName);
            populateImageSummarySheet(ws, tData);
        });

        const buffer = await workbook.xlsx.writeBuffer();
        const primary = testsData[0];
        const baseHeading = primary.customBase || primary.customHeading || `${primary.examDate ? primary.examDate + '_' : ''}${primary.stream ? primary.stream + '_' : ''}${primary.test}`;
        const filePrefix = testsData.length === 1
            ? sanitizeFileName(baseHeading)
            : sanitizeFileName(`${baseHeading}_plus_${testsData.length - 1}_tests`);
        const fileName = `${filePrefix}_W&U_Summary_NEET(Micro).xlsx`;
        saveAs(new Blob([buffer]), fileName);
        logActivity(userData, 'Exported NEET(Micro) Summary Excel', { file: fileName });
    };

    // Helper styles for Web View carbon copy
    const microCellBorder = '1px solid #FF6600';
    const microDashBorder = '1px dashed #FF6600';
    const microThickBorder = '2px solid #FF6600';
    const microBlueBorder = '1px solid #333399';

    return (
        <div className="report-container">
            <LoadingTimer isLoading={loading} />

            {/* Top Action Bar & Tabs */}
            <div className="report-actions-top" style={{ flexWrap: 'wrap', gap: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <h3 className="section-title" style={{ margin: 0 }}>NEET(Micro)</h3>
                    <div
                        style={{
                            display: 'inline-flex',
                            background: '#f1f5f9',
                            padding: '4px',
                            borderRadius: '10px',
                            border: '1px solid #cbd5e1',
                            gap: '4px'
                        }}
                    >
                        <button
                            type="button"
                            onClick={() => setActiveTab('excel')}
                            style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                padding: '7px 14px',
                                borderRadius: '8px',
                                border: 'none',
                                cursor: 'pointer',
                                fontWeight: 700,
                                fontSize: '0.82rem',
                                background: activeTab === 'excel' ? '#4f46e5' : 'transparent',
                                color: activeTab === 'excel' ? '#ffffff' : '#475569',
                                transition: 'all 0.15s ease'
                            }}
                        >
                            <FileSpreadsheet size={15} />
                            Excel Based (NEET Micro)
                        </button>
                        <button
                            type="button"
                            onClick={() => setActiveTab('image')}
                            style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                padding: '7px 14px',
                                borderRadius: '8px',
                                border: 'none',
                                cursor: 'pointer',
                                fontWeight: 700,
                                fontSize: '0.82rem',
                                background: activeTab === 'image' ? '#0f766e' : 'transparent',
                                color: activeTab === 'image' ? '#ffffff' : '#475569',
                                transition: 'all 0.15s ease'
                            }}
                        >
                            <ClipboardList size={15} />
                            W &amp; U Summary
                        </button>
                    </div>
                </div>

                <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <div
                        style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                            background: '#f8fafc',
                            padding: '4px 8px',
                            borderRadius: '8px',
                            border: '1px solid #cbd5e1'
                        }}
                    >
                        <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', whiteSpace: 'nowrap' }}>
                            TOT &ge;
                        </span>
                        <select
                            value={['', '600', '650', '550', '500'].includes(minTot) ? minTot : 'custom'}
                            onChange={(e) => {
                                const val = e.target.value;
                                if (val === 'custom') {
                                    if (['', '600', '650', '550', '500'].includes(minTot)) setMinTot('600');
                                } else {
                                    setMinTot(val);
                                }
                            }}
                            style={{
                                padding: '4px 8px',
                                borderRadius: '6px',
                                border: '1px solid #cbd5e1',
                                fontWeight: 600,
                                fontSize: '0.8rem',
                                background: '#fff'
                            }}
                        >
                            <option value="">All</option>
                            <option value="600">&ge; 600</option>
                            <option value="650">&ge; 650</option>
                            <option value="550">&ge; 550</option>
                            <option value="500">&ge; 500</option>
                            <option value="custom">Custom</option>
                        </select>
                        <input
                            type="number"
                            min="0"
                            max="720"
                            placeholder="e.g. 600"
                            value={minTot}
                            onChange={(e) => setMinTot(e.target.value)}
                            style={{
                                width: '76px',
                                padding: '4px 8px',
                                borderRadius: '6px',
                                border: '1px solid #cbd5e1',
                                fontWeight: 600,
                                fontSize: '0.8rem',
                                background: '#fff'
                            }}
                        />
                        {activeTest && (
                            <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#4f46e5', whiteSpace: 'nowrap' }}>
                                ({activeTest.totalStudents})
                            </span>
                        )}
                    </div>

                    {testsData.length > 1 && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#475569' }}>Test:</span>
                            <select
                                value={selectedTestIdx}
                                onChange={(e) => setSelectedTestIdx(Number(e.target.value))}
                                style={{
                                    padding: '7px 10px',
                                    borderRadius: '8px',
                                    border: '1px solid #cbd5e1',
                                    fontWeight: 600,
                                    fontSize: '0.82rem',
                                    background: '#fff'
                                }}
                            >
                                {testsData.map((t, i) => (
                                    <option key={t.test} value={i}>
                                        {t.test} ({t.totalStudents} students)
                                    </option>
                                ))}
                            </select>
                        </div>
                    )}

                    <button
                        className="btn-primary"
                        onClick={() => fetchData(minTot)}
                        style={{ backgroundColor: '#6366f1', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                    >
                        <RefreshCw size={15} />
                        Refresh
                    </button>

                    {activeTab === 'excel' ? (
                        <button
                            className="btn-primary"
                            onClick={downloadExcelBased}
                            disabled={testsData.length === 0}
                            style={{ backgroundColor: '#10b981', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                        >
                            <Download size={15} />
                            Download NEET(Micro) Excel
                        </button>
                    ) : (
                        <button
                            className="btn-primary"
                            onClick={downloadImageBased}
                            disabled={testsData.length === 0}
                            style={{ backgroundColor: '#0d9488', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                        >
                            <Download size={15} />
                            Download Summary Excel
                        </button>
                    )}
                </div>
            </div>

            {activeTest ? (
                activeTab === 'excel' ? (
                    /* TAB 1: EXCEL BASED (Carbon copy of Count Template.xls) */
                    <div className="report-section" style={{ overflow: 'hidden', background: '#ffffff', padding: '12px', borderRadius: '12px' }}>
                        <div style={{ maxHeight: 'calc(100vh - 330px)', overflow: 'auto', border: '1px solid #e2e8f0' }}>
                            <table
                                style={{
                                    borderCollapse: 'collapse',
                                    width: 'max-content',
                                    minWidth: '100%',
                                    background: '#ffffff',
                                    fontFamily: 'Arial, sans-serif'
                                }}
                            >
                                <thead>
                                    {/* Row 1: Sri Chaitanya Educational Institutions */}
                                    <tr>
                                        <th
                                            colSpan={38}
                                            style={{
                                                fontFamily: 'Impact, Arial Black, sans-serif',
                                                fontSize: '22px',
                                                fontWeight: 'normal',
                                                color: '#FF0000',
                                                background: '#FFFFFF',
                                                textAlign: 'center',
                                                padding: '6px 8px',
                                                border: 'none'
                                            }}
                                        >
                                            Sri Chaitanya Educational Institutions
                                        </th>
                                    </tr>
                                    {/* Row 2: INDIA */}
                                    <tr>
                                        <th
                                            colSpan={38}
                                            style={{
                                                fontFamily: '"Tw Cen MT", Arial, sans-serif',
                                                fontSize: '14px',
                                                fontWeight: 'bold',
                                                color: '#000000',
                                                background: '#FFFFFF',
                                                textAlign: 'center',
                                                padding: '3px 8px',
                                                borderBottom: '2px solid #33CCCC'
                                            }}
                                        >
                                            INDIA
                                        </th>
                                    </tr>
                                    {/* Row 3: Dynamic Test Heading */}
                                    <tr>
                                        <th
                                            colSpan={38}
                                            style={{
                                                fontFamily: '"Franklin Gothic Book", Arial, sans-serif',
                                                fontSize: '18px',
                                                fontWeight: 'bold',
                                                color: '#000000',
                                                background: '#FFFFFF',
                                                textAlign: 'center',
                                                padding: '6px 8px'
                                            }}
                                        >
                                            {activeTest.microHeading}
                                        </th>
                                    </tr>
                                    {/* Row 4: Main Column Headers */}
                                    <tr style={{ backgroundColor: '#CCFFFF', color: '#800080', fontSize: '11px', fontWeight: 'bold' }}>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', minWidth: '85px' }}>ID_NO</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 8px', minWidth: '210px' }}>Name of the Student</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', minWidth: '50px' }}>Sec</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 8px', minWidth: '180px' }}>CAMPUS NAME</th>
                                        <th style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, padding: '3px 6px' }}>TOT</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px' }}>%</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', whiteSpace: 'pre-line' }}>{'AIR\nRANK'}</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', whiteSpace: 'pre-line' }}>{'State\nRANK'}</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', whiteSpace: 'pre-line' }}>{'Camp\nRANK'}</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', whiteSpace: 'pre-line' }}>{'Sec\nRANK'}</th>

                                        {/* BOT */}
                                        <th style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, padding: '3px 6px' }}>BOT</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', whiteSpace: 'pre-line' }}>{'BOT\nRANK'}</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px' }}>%</th>
                                        <th colSpan={4} style={{ background: '#FFFF99', color: '#003366', border: microBlueBorder, padding: '3px 6px' }}>Bot_Qs</th>

                                        {/* ZOO */}
                                        <th style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, padding: '3px 6px' }}>ZOO</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', whiteSpace: 'pre-line' }}>{'ZOO\nRANK'}</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px' }}>%</th>
                                        <th colSpan={4} style={{ background: '#FFFF99', color: '#003366', border: microBlueBorder, padding: '3px 6px' }}>Zoo_Qs</th>

                                        {/* PHY */}
                                        <th style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, padding: '3px 6px' }}>PHY</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', whiteSpace: 'pre-line' }}>{'PHY\nRANK'}</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px' }}>%</th>
                                        <th colSpan={4} style={{ background: '#FFFF99', color: '#003366', border: microBlueBorder, padding: '3px 6px' }}>Phy_Qs</th>

                                        {/* CHE */}
                                        <th style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, padding: '3px 6px' }}>CHE</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px', whiteSpace: 'pre-line' }}>{'CHE\nRANK'}</th>
                                        <th rowSpan={2} style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '4px 6px' }}>%</th>
                                        <th colSpan={4} style={{ background: '#FFFF99', color: '#003366', border: microBlueBorder, padding: '3px 6px' }}>Che_Qs</th>
                                    </tr>
                                    {/* Row 5: Sub-Headers */}
                                    <tr style={{ fontSize: '11px', fontWeight: 'bold' }}>
                                        <th style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '3px 6px' }}>720</th>

                                        {['bot', 'zoo', 'phy', 'che'].map(sKey => (
                                            <React.Fragment key={sKey}>
                                                <th style={{ background: '#CCFFFF', color: '#800080', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '3px 6px' }}>180</th>
                                                <th style={{ background: '#0066CC', color: '#FFFF99', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '3px 6px' }}>W</th>
                                                <th style={{ background: '#0066CC', color: '#FFFF00', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '3px 8px', minWidth: '80px' }}>W_Qs</th>
                                                <th style={{ background: '#993300', color: '#FFFF99', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '3px 6px' }}>U</th>
                                                <th style={{ background: '#993300', color: '#FFFF00', border: microBlueBorder, borderBottom: '2px solid #333399', padding: '3px 8px', minWidth: '80px' }}>U_Qs</th>
                                            </React.Fragment>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {activeTest.students.map((s) => (
                                        <tr key={s.idNo} style={{ height: '24px', background: '#FFFFFF' }}>
                                            <td style={{ border: microCellBorder, borderLeft: microThickBorder, textAlign: 'right', padding: '2px 6px', fontSize: '12px', color: '#000000' }}>{s.idNo}</td>
                                            <td style={{ border: microCellBorder, textAlign: 'left', padding: '2px 8px', fontSize: '11px', color: '#000000', whiteSpace: 'nowrap' }}>{s.name}</td>
                                            <td style={{ border: microCellBorder, textAlign: 'left', padding: '2px 6px', fontSize: '10px', color: '#000000' }}>{s.sec}</td>
                                            <td style={{ border: microCellBorder, textAlign: 'left', padding: '2px 8px', fontSize: '11px', color: '#000000', whiteSpace: 'nowrap' }}>{s.campus}</td>
                                            <td style={{ background: '#E4DFEC', color: '#FF0000', fontWeight: 'bold', fontSize: '13px', textAlign: 'center', border: microCellBorder, padding: '2px 6px' }}>{s.tot}</td>
                                            <td style={{ color: '#0000FF', fontWeight: 'bold', fontSize: '12px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.totPct.toFixed(2)}</td>
                                            <td style={{ color: '#0000FF', fontWeight: 'bold', fontSize: '12px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.airRank || ''}</td>
                                            <td style={{ color: '#008000', fontWeight: 'bold', fontSize: '12px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.stateRank}</td>
                                            <td style={{ color: '#000000', fontSize: '12px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.campRank}</td>
                                            <td style={{ color: '#000000', fontSize: '12px', textAlign: 'center', border: microDashBorder, borderRight: microThickBorder, padding: '2px 6px' }}>{s.secRank}</td>

                                            {/* BOT */}
                                            <td style={{ background: '#FFCC99', color: '#000000', fontWeight: 'bold', fontSize: '13px', textAlign: 'center', border: microDashBorder, borderLeft: microThickBorder, padding: '2px 6px' }}>{s.bot}</td>
                                            <td style={{ color: '#000000', fontSize: '13px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.botRank || ''}</td>
                                            <td style={{ color: '#FF0000', fontWeight: 'bold', fontSize: '12px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.botPct.toFixed(2)}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif' }}>{s.botWCount}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif', whiteSpace: 'nowrap' }}>{s.botWQs}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif' }}>{s.botUCount}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif', whiteSpace: 'nowrap' }}>{s.botUQs}</td>

                                            {/* ZOO */}
                                            <td style={{ background: '#FFCC99', color: '#000000', fontWeight: 'bold', fontSize: '13px', textAlign: 'center', border: microDashBorder, borderLeft: microThickBorder, padding: '2px 6px' }}>{s.zoo}</td>
                                            <td style={{ color: '#000000', fontSize: '13px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.zooRank || ''}</td>
                                            <td style={{ color: '#FF0000', fontWeight: 'bold', fontSize: '12px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.zooPct.toFixed(2)}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif' }}>{s.zooWCount}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif', whiteSpace: 'nowrap' }}>{s.zooWQs}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif' }}>{s.zooUCount}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif', whiteSpace: 'nowrap' }}>{s.zooUQs}</td>

                                            {/* PHY */}
                                            <td style={{ background: '#FFCC99', color: '#000000', fontWeight: 'bold', fontSize: '13px', textAlign: 'center', border: microDashBorder, borderLeft: microThickBorder, padding: '2px 6px' }}>{s.phy}</td>
                                            <td style={{ color: '#000000', fontSize: '13px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.phyRank || ''}</td>
                                            <td style={{ color: '#FF0000', fontWeight: 'bold', fontSize: '12px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.phyPct.toFixed(2)}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif' }}>{s.phyWCount}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif', whiteSpace: 'nowrap' }}>{s.phyWQs}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif' }}>{s.phyUCount}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif', whiteSpace: 'nowrap' }}>{s.phyUQs}</td>

                                            {/* CHE */}
                                            <td style={{ background: '#FFCC99', color: '#000000', fontWeight: 'bold', fontSize: '13px', textAlign: 'center', border: microDashBorder, borderLeft: microThickBorder, padding: '2px 6px' }}>{s.che}</td>
                                            <td style={{ color: '#000000', fontSize: '13px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.cheRank || ''}</td>
                                            <td style={{ color: '#FF0000', fontWeight: 'bold', fontSize: '12px', textAlign: 'center', border: microDashBorder, padding: '2px 6px' }}>{s.chePct.toFixed(2)}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif' }}>{s.cheWCount}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif', whiteSpace: 'nowrap' }}>{s.cheWQs}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif' }}>{s.cheUCount}</td>
                                            <td style={{ color: '#0066CC', fontWeight: 'bold', fontSize: '11px', textAlign: 'center', border: microBlueBorder, padding: '2px 6px', fontFamily: '"Franklin Gothic Book", Arial, sans-serif', whiteSpace: 'nowrap' }}>{s.cheUQs}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                ) : (
                    /* TAB 2: IMAGE BASED (Carbon copy of count template.jpeg) */
                    <div className="report-section" style={{ overflow: 'hidden', background: '#ffffff', padding: '12px', borderRadius: '12px' }}>
                        {(() => {
                            const summary = activeTest.imageSummary || { totalStudents: 0, subjects: {}, campuses: [] };
                            const subjBlocks = [
                                { key: 'BOTANY', label: 'BOTANY', bg: '#006666' },
                                { key: 'ZOOLOGY', label: 'ZOOLOGY', bg: '#993333' },
                                { key: 'PHYSICS', label: 'PHYSICS', bg: '#5F497A' },
                                { key: 'CHEMISTRY', label: 'CHEMISTRY', bg: '#366092' }
                            ].map(b => ({
                                ...b,
                                questions: summary.subjects?.[b.key]?.length ? summary.subjects[b.key] : [{ label: '-', totalCount: 0 }]
                            }));
                            const flatQs = subjBlocks.flatMap(b =>
                                b.questions.map((q, idx) => ({
                                    ...q,
                                    isEnd: idx === b.questions.length - 1
                                }))
                            );

                            const gridBorder = '1px solid #d9d9d9';
                            const dividerRight = '2px solid #7030A0';

                            return (
                                <div style={{ maxHeight: 'calc(100vh - 330px)', overflow: 'auto', border: '1px solid #e2e8f0' }}>
                                    <table
                                        style={{
                                            borderCollapse: 'collapse',
                                            width: 'max-content',
                                            minWidth: '100%',
                                            background: '#FFFFFF',
                                            fontFamily: 'Calibri, Arial, sans-serif',
                                            fontSize: '12px'
                                        }}
                                    >
                                        <thead>
                                            {/* Row 1: Test Heading + NTEN + Subject Banners */}
                                            <tr>
                                                <th
                                                    style={{
                                                        background: '#FFFFFF',
                                                        color: '#E26B0A',
                                                        fontWeight: 'bold',
                                                        fontSize: '13px',
                                                        padding: '6px 12px',
                                                        border: gridBorder,
                                                        textAlign: 'center',
                                                        whiteSpace: 'nowrap'
                                                    }}
                                                >
                                                    {activeTest.imageHeading}
                                                </th>
                                                <th
                                                    style={{
                                                        background: '#FF0000',
                                                        color: '#FFFFFF',
                                                        fontWeight: 'bold',
                                                        fontSize: '13px',
                                                        padding: '6px 12px',
                                                        border: gridBorder,
                                                        borderRight: dividerRight,
                                                        textAlign: 'center'
                                                    }}
                                                >
                                                    NTEN
                                                </th>
                                                {subjBlocks.map(sb => (
                                                    <th
                                                        key={sb.key}
                                                        colSpan={sb.questions.length}
                                                        style={{
                                                            background: sb.bg,
                                                            color: '#FFFFFF',
                                                            fontWeight: 'bold',
                                                            fontSize: '13px',
                                                            padding: '6px 8px',
                                                            border: gridBorder,
                                                            borderRight: dividerRight,
                                                            textAlign: 'center'
                                                        }}
                                                    >
                                                        {sb.label}
                                                    </th>
                                                ))}
                                            </tr>

                                            {/* Row 2: WRONG & UNATTEMPTED_TOPPERS + Total Student Count + Per-Q Total Counts */}
                                            <tr>
                                                <th
                                                    style={{
                                                        background: '#FFFFFF',
                                                        color: '#FF0000',
                                                        fontWeight: 'bold',
                                                        fontSize: '12px',
                                                        padding: '5px 12px',
                                                        border: gridBorder,
                                                        textAlign: 'center',
                                                        whiteSpace: 'nowrap'
                                                    }}
                                                >
                                                    WRONG &amp; UNATTEMPTED_TOPPERS
                                                </th>
                                                <th
                                                    style={{
                                                        background: '#7030A0',
                                                        color: '#FFFF99',
                                                        fontWeight: 'bold',
                                                        fontSize: '13px',
                                                        padding: '5px 10px',
                                                        border: gridBorder,
                                                        borderRight: dividerRight,
                                                        textAlign: 'center'
                                                    }}
                                                >
                                                    {summary.totalStudents}
                                                </th>
                                                {flatQs.map((fq, idx) => (
                                                    <th
                                                        key={`${fq.label}-${idx}`}
                                                        style={{
                                                            background: '#006666',
                                                            color: '#FFFFFF',
                                                            fontWeight: 'bold',
                                                            fontSize: '12px',
                                                            padding: '5px 8px',
                                                            border: gridBorder,
                                                            borderRight: fq.isEnd ? dividerRight : gridBorder,
                                                            textAlign: 'center',
                                                            minWidth: '38px'
                                                        }}
                                                    >
                                                        {fq.totalCount}
                                                    </th>
                                                ))}
                                            </tr>

                                            {/* Row 3: CAMPUS + COUNT + Q# Headers */}
                                            <tr style={{ background: '#D9E1F2', color: '#000000' }}>
                                                <th
                                                    style={{
                                                        background: '#D9E1F2',
                                                        color: '#000000',
                                                        fontWeight: 'bold',
                                                        fontSize: '12px',
                                                        padding: '5px 12px',
                                                        border: gridBorder,
                                                        textAlign: 'left'
                                                    }}
                                                >
                                                    CAMPUS
                                                </th>
                                                <th
                                                    style={{
                                                        background: '#D9E1F2',
                                                        color: '#000000',
                                                        fontWeight: 'bold',
                                                        fontSize: '12px',
                                                        padding: '5px 10px',
                                                        border: gridBorder,
                                                        borderRight: dividerRight,
                                                        textAlign: 'center'
                                                    }}
                                                >
                                                    COUNT
                                                </th>
                                                {flatQs.map((fq, idx) => (
                                                    <th
                                                        key={`q-${fq.label}-${idx}`}
                                                        style={{
                                                            background: '#D9E1F2',
                                                            color: '#000000',
                                                            fontWeight: 'bold',
                                                            fontSize: '11px',
                                                            padding: '5px 6px',
                                                            border: gridBorder,
                                                            borderRight: fq.isEnd ? dividerRight : gridBorder,
                                                            textAlign: 'center'
                                                        }}
                                                    >
                                                        {fq.label}
                                                    </th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {(summary.campuses || []).map(camp => (
                                                <tr key={camp.campus} style={{ background: '#FFFFFF' }}>
                                                    <td
                                                        style={{
                                                            border: gridBorder,
                                                            padding: '4px 12px',
                                                            textAlign: 'left',
                                                            color: '#000000',
                                                            fontSize: '12px',
                                                            whiteSpace: 'nowrap'
                                                        }}
                                                    >
                                                        {camp.campus}
                                                    </td>
                                                    <td
                                                        style={{
                                                            border: gridBorder,
                                                            borderRight: dividerRight,
                                                            padding: '4px 10px',
                                                            textAlign: 'center',
                                                            fontWeight: 'bold',
                                                            color: '#000000',
                                                            fontSize: '12px'
                                                        }}
                                                    >
                                                        {camp.studentCount}
                                                    </td>
                                                    {flatQs.map((fq, idx) => {
                                                        const val = fq.label !== '-' ? (camp.counts?.[fq.label] ?? 0) : 0;
                                                        return (
                                                            <td
                                                                key={`${camp.campus}-${fq.label}-${idx}`}
                                                                style={{
                                                                    border: gridBorder,
                                                                    borderRight: fq.isEnd ? dividerRight : gridBorder,
                                                                    padding: '4px 6px',
                                                                    textAlign: 'center',
                                                                    fontWeight: val > 0 ? 'bold' : 'normal',
                                                                    color: val > 0 ? '#000000' : '#D9D9D9',
                                                                    fontSize: '12px'
                                                                }}
                                                            >
                                                                {val}
                                                            </td>
                                                        );
                                                    })}
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            );
                        })()}
                    </div>
                )
            ) : (
                !loading && (
                    <div className="empty-state">
                        <p>Select at least one <strong>Test</strong> from the filters above to view and download the <strong>NEET(Micro)</strong> reports.</p>
                    </div>
                )
            )}

            <Modal
                isOpen={modal.isOpen}
                onClose={() => setModal({ ...modal, isOpen: false })}
                title={modal.title}
                message={modal.message}
                type={modal.type}
            />
        </div>
    );
};

export default NeetMicroReport;
