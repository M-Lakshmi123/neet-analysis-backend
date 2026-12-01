import React, { useState, useEffect, useRef } from 'react';
import LoadingTimer from './LoadingTimer';
import FilterBar from './FilterBar';
import { API_URL, buildQueryParams, formatDate } from '../utils/apiHelper';
import { useAuth } from './auth/AuthProvider';
import jsPDF from 'jspdf';
import ExcelJS from 'exceljs';
import { saveAs } from 'file-saver';
import JSZip from 'jszip';
import Select from 'react-select';
import { logActivity } from '../utils/activityLogger';

// Subject Sorting Order: BOTANY first, then ZOOLOGY, PHYSICS, CHEMISTRY
const SUBJECT_ORDER = {
    "BOTANY": 1,
    "ZOOLOGY": 2,
    "PHYSICS": 3,
    "CHEMISTRY": 4
};

const getSubjectOrder = (subject) => {
    const s = String(subject).toUpperCase();
    return SUBJECT_ORDER[s] || 99;
};

const normalizeMetaVal = (val) => String(val || '').trim().toUpperCase();
const isValidMetaVal = (val) => {
    const s = String(val || '').trim();
    return s !== '' && s !== '--' && s.toUpperCase() !== 'NULL';
};
const matchesMultiSelect = (qVal, selectedOpts) => {
    if (!selectedOpts || selectedOpts.length === 0) return true;
    const normQ = normalizeMetaVal(qVal);
    return selectedOpts.some(opt => normalizeMetaVal(opt.value) === normQ);
};
const toSelectOptions = (values) =>
    [...new Set(values.map(v => String(v || '').trim()).filter(isValidMetaVal))]
        .sort((a, b) => a.localeCompare(b))
        .map(v => ({ value: v, label: v }));

const ErrorReport = ({ filters, setFilters }) => {
    const { userData, isAdmin } = useAuth();
    // Use props filters
    const [subjectFilter, setSubjectFilter] = useState({ value: 'ALL', label: 'All Subjects' });
    const [topicFilter, setTopicFilter] = useState([]);
    const [subTopicFilter, setSubTopicFilter] = useState([]);
    const [questionTypeFilter, setQuestionTypeFilter] = useState([]);
    const [statementFilter, setStatementFilter] = useState([]);
    const [remoteQuestionOptions, setRemoteQuestionOptions] = useState({
        topics: [],
        subTopics: [],
        questionTypes: [],
        statements: []
    });
    const [topLimitFilter, setTopLimitFilter] = useState({ value: 100, label: 'Top 100 Students' });
    const [reportData, setReportData] = useState([]);
    const [loading, setLoading] = useState(false);
    const [generatingPdf, setGeneratingPdf] = useState(false);
    const [pdfProgress, setPdfProgress] = useState('');
    const [generatingExcel, setGeneratingExcel] = useState(false);
    const [excelProgress, setExcelProgress] = useState('');
    const [zoom, setZoom] = useState(1);
    const reportRef = useRef(null);

    // Subject Options
    const subjectOptions = [
        { value: 'ALL', label: 'All Subjects' },
        { value: 'PHYSICS', label: 'Physics' },
        { value: 'CHEMISTRY', label: 'Chemistry' },
        { value: 'BOTANY', label: 'Botany' },
        { value: 'ZOOLOGY', label: 'Zoology' }
    ];

    // Top Limit Options
    const topLimitOptions = [
        { value: 5, label: 'Top 5 Students' },
        { value: 10, label: 'Top 10 Students' },
        { value: 15, label: 'Top 15 Students' },
        { value: 18, label: 'Top 18 Students' },
        { value: 20, label: 'Top 20 Students' },
        { value: 25, label: 'Top 25 Students' },
        { value: 50, label: 'Top 50 Students' },
        { value: 100, label: 'Top 100 Students' },
        { value: 'ALL', label: 'All Students' }
    ];

    const filterScopeKey = JSON.stringify({
        academicYear: filters.academicYear,
        stream: filters.stream,
        testType: filters.testType,
        test: filters.test
    });

    // Clear question-level selections when test scope changes
    useEffect(() => {
        setTopicFilter([]);
        setSubTopicFilter([]);
        setQuestionTypeFilter([]);
        setStatementFilter([]);
    }, [filterScopeKey]);

    // Clear Report Data when filters change to avoid mismatch
    useEffect(() => {
        setReportData([]);
    }, [filters]);

    // Preload question filter options from server before View Report is clicked
    useEffect(() => {
        if (reportData.length > 0) return;
        const hasScope = (filters.test && filters.test.length > 0) || (filters.testType && filters.testType.length > 0);
        if (!hasScope) {
            setRemoteQuestionOptions({ topics: [], subTopics: [], questionTypes: [], statements: [] });
            return;
        }

        const controller = new AbortController();
        const fetchQuestionFilterOptions = async () => {
            try {
                const params = buildQueryParams(filters);
                if (subjectFilter.value !== 'ALL') params.append('subject', subjectFilter.value);
                topicFilter.forEach(opt => params.append('topic', opt.value));
                subTopicFilter.forEach(opt => params.append('subTopic', opt.value));
                questionTypeFilter.forEach(opt => params.append('questionType', opt.value));

                const res = await fetch(`${API_URL}/api/erp/question-filters?${params.toString()}`, {
                    signal: controller.signal
                });
                if (!res.ok) return;
                const data = await res.json();
                setRemoteQuestionOptions({
                    topics: toSelectOptions(data.topics || []),
                    subTopics: toSelectOptions(data.subTopics || []),
                    questionTypes: toSelectOptions(data.questionTypes || []),
                    statements: toSelectOptions(data.statements || [])
                });
            } catch (err) {
                if (err.name !== 'AbortError') {
                    console.warn('Question filter preload skipped:', err.message);
                }
            }
        };

        fetchQuestionFilterOptions();
        return () => controller.abort();
    }, [filters, reportData.length, subjectFilter, topicFilter, subTopicFilter, questionTypeFilter]);

    // Handle View Report Button Click
    const handleViewReport = async () => {
        if (filters.test.length === 0 && filters.studentSearch.length === 0) {
            alert("Please select at least one Test or Student.");
            return;
        }

        setLoading(true);
        try {
            const params = buildQueryParams(filters);
            const res = await fetch(`${API_URL}/api/erp/report?${params.toString()}`);
            const data = await res.json();

            // Group Data
            const grouped = {};
            data.forEach(row => {
                const studKey = `${row.STUD_ID}_${row.Student_Name}`;
                if (!grouped[studKey]) {
                    grouped[studKey] = {
                        info: {
                            name: row.Student_Name,
                            id: row.STUD_ID,
                            branch: row.Branch,
                            stream: row.Stream
                        },
                        tests: {}
                    };
                }
                const testKey = row.Test;
                if (!grouped[studKey].tests[testKey]) {
                    grouped[studKey].tests[testKey] = {
                        meta: {
                            testName: row.Test,
                            date: row.Exam_Date,
                            tot: row.Tot_720,
                            air: row.AIR,
                            bot: row.Botany,
                            b_rank: row.B_Rank,
                            zoo: row.Zoology,
                            z_rank: row.Z_Rank,
                            phy: row.Physics,
                            p_rank: row.P_Rank,
                            chem: row.Chemistry,
                            c_rank: row.C_Rank,
                            customHeading: row.Custom_Heading
                        },
                        questions: []
                    };
                }
                grouped[studKey].tests[testKey].questions.push(row);
            });

            // Process & Sort Tests & Questions
            const processed = Object.values(grouped).map(student => {
                let testsArr = Object.values(student.tests);

                const parseDate = (d) => {
                    if (!d || typeof d !== 'string') return 0;
                    const clean = d.replace(/\//g, '-');
                    const parts = clean.split('-');
                    if (parts.length !== 3) return 0;
                    const [day, month, year] = parts.map(Number);
                    const fullYear = year < 100 ? 2000 + year : year;
                    return new Date(fullYear, month - 1, day).getTime();
                };

                // Sort Tests by Date (Oldest to Newest)
                testsArr.sort((a, b) => {
                    return parseDate(a.meta.date) - parseDate(b.meta.date);
                });

                // Sort Questions by Subject, and then strictly in ascending numerical order of Question Number (Q_No: 1, 2, 3, 4...)
                testsArr = testsArr.map(t => {
                    t.questions.sort((a, b) => {
                        // 1. Sort by Subject (BOTANY -> ZOOLOGY -> PHYSICS -> CHEMISTRY)
                        const subA = getSubjectOrder(a.Subject);
                        const subB = getSubjectOrder(b.Subject);
                        if (subA !== subB) return subA - subB;

                        // 2. Sort strictly by Question Number (1, 2, 3, 4...)
                        const getQNum = (val) => {
                            if (!val) return 0;
                            const clean = String(val).replace(/\D/g, '');
                            return parseInt(clean, 10) || 0;
                        };
                        const qNoA = getQNum(a.Q_No);
                        const qNoB = getQNum(b.Q_No);
                        if (qNoA !== qNoB) return qNoA - qNoB;

                        // 3. Fallback to Topic (A to Z)
                        const topicA = String(a.Topic || '').trim().toUpperCase();
                        const topicB = String(b.Topic || '').trim().toUpperCase();
                        const topicComp = topicA.localeCompare(topicB);
                        if (topicComp !== 0) return topicComp;

                        // 4. Fallback to Sub Topic (A to Z)
                        const subTopicA = String(a.Sub_Topic || '').trim().toUpperCase();
                        const subTopicB = String(b.Sub_Topic || '').trim().toUpperCase();
                        return subTopicA.localeCompare(subTopicB);
                    });
                    return t;
                });

                // Calculate summary metrics for topper ranking
                let sumTot = 0;
                let bestAir = 999999;
                let maxTot = 0;
                testsArr.forEach(t => {
                    const tot = parseFloat(t.meta?.tot) || 0;
                    const air = parseFloat(t.meta?.air) || 999999;
                    sumTot += tot;
                    if (tot > maxTot) maxTot = tot;
                    if (air > 0 && air < bestAir) bestAir = air;
                });
                const avgTot = testsArr.length > 0 ? (sumTot / testsArr.length) : 0;

                return { 
                    ...student, 
                    tests: testsArr,
                    avgTot,
                    bestAir,
                    maxTot
                };
            });

            // TOPPER RANKING LOGIC:
            // When filters/all tests are selected, rank students by average marks from all tests (descending),
            // with best AIR as tiebreaker (ascending), then maxTot, then student name.
            processed.sort((a, b) => {
                if (Math.abs(b.avgTot - a.avgTot) > 0.001) {
                    return b.avgTot - a.avgTot;
                }
                if (a.bestAir !== b.bestAir) {
                    return a.bestAir - b.bestAir;
                }
                if (b.maxTot !== a.maxTot) {
                    return b.maxTot - a.maxTot;
                }
                return (a.info?.name || '').localeCompare(b.info?.name || '');
            });

            setReportData(processed);

            // Log activity
            logActivity(userData, 'Generated Error Report', {
                studentCount: processed.length,
                subject: subjectFilter.label,
                topLimit: topLimitFilter.label
            });

        } catch (err) {
            console.error("Error fetching report:", err);
            alert("Failed to fetch report data.");
        } finally {
            setLoading(false);
        }
    };

    // Cascading question-level options derived from loaded reportData (or server preload before View Report)
    const questionFilterOptions = React.useMemo(() => {
        if (!reportData || reportData.length === 0) {
            return remoteQuestionOptions;
        }

        const allQuestions = [];
        reportData.forEach(student => {
            student.tests.forEach(test => {
                test.questions.forEach(q => allQuestions.push(q));
            });
        });

        const afterSubject = subjectFilter.value === 'ALL'
            ? allQuestions
            : allQuestions.filter(q => normalizeMetaVal(q.Subject) === subjectFilter.value);
        const afterTopic = afterSubject.filter(q => matchesMultiSelect(q.Topic, topicFilter));
        const afterSubTopic = afterTopic.filter(q => matchesMultiSelect(q.Sub_Topic, subTopicFilter));
        const afterQuestionType = afterSubTopic.filter(q => matchesMultiSelect(q.Question_Type, questionTypeFilter));

        return {
            topics: toSelectOptions(afterSubject.map(q => q.Topic)),
            subTopics: toSelectOptions(afterTopic.map(q => q.Sub_Topic)),
            questionTypes: toSelectOptions(afterSubTopic.map(q => q.Question_Type)),
            statements: toSelectOptions(afterQuestionType.map(q => q.Statement))
        };
    }, [reportData, remoteQuestionOptions, subjectFilter, topicFilter, subTopicFilter, questionTypeFilter]);

    // Prune invalid cascading selections when upstream filters narrow available options
    useEffect(() => {
        if (reportData.length === 0) return;
        const pruneSelection = (current, validOptions, setter) => {
            if (current.length === 0) return;
            const validSet = new Set(validOptions.map(o => normalizeMetaVal(o.value)));
            const next = current.filter(opt => validSet.has(normalizeMetaVal(opt.value)));
            if (next.length !== current.length) {
                setter(next);
            }
        };
        pruneSelection(topicFilter, questionFilterOptions.topics, setTopicFilter);
        pruneSelection(subTopicFilter, questionFilterOptions.subTopics, setSubTopicFilter);
        pruneSelection(questionTypeFilter, questionFilterOptions.questionTypes, setQuestionTypeFilter);
        pruneSelection(statementFilter, questionFilterOptions.statements, setStatementFilter);
    }, [reportData.length, questionFilterOptions, topicFilter, subTopicFilter, questionTypeFilter, statementFilter]);

    const hasActiveQuestionFilters =
        subjectFilter.value !== 'ALL' ||
        topicFilter.length > 0 ||
        subTopicFilter.length > 0 ||
        questionTypeFilter.length > 0 ||
        statementFilter.length > 0;

    const handleClearQuestionFilters = () => {
        setSubjectFilter(subjectOptions[0]);
        setTopicFilter([]);
        setSubTopicFilter([]);
        setQuestionTypeFilter([]);
        setStatementFilter([]);
    };

    // Apply Subject, Topic, Sub Topic, Question Type, and Statement Filters
    const getFilteredQuestions = (questions) => {
        return questions.filter(q => {
            if (subjectFilter.value !== 'ALL' && normalizeMetaVal(q.Subject) !== subjectFilter.value) {
                return false;
            }
            if (!matchesMultiSelect(q.Topic, topicFilter)) return false;
            if (!matchesMultiSelect(q.Sub_Topic, subTopicFilter)) return false;
            if (!matchesMultiSelect(q.Question_Type, questionTypeFilter)) return false;
            if (!matchesMultiSelect(q.Statement, statementFilter)) return false;
            return true;
        });
    };

    // Helper: Load Image with memory-safe downsampling to prevent ArrayBuffer overflow
    const loadImage = (src) => {
        if (!src) return Promise.resolve(null);
        return new Promise((resolve) => {
            const img = new Image();
            img.crossOrigin = "Anonymous";
            img.src = src;
            img.onload = () => {
                try {
                    // Downscale large question/solution images to max 700px with JPEG compression
                    // This prevents browser memory blowup (Array buffer allocation failed) on bulk downloads
                    const MAX_DIM = 700;
                    if (img.width > MAX_DIM || img.height > MAX_DIM) {
                        const canvas = document.createElement('canvas');
                        let w = img.width;
                        let h = img.height;
                        if (w > h) {
                            if (w > MAX_DIM) {
                                h = Math.round((h * MAX_DIM) / w);
                                w = MAX_DIM;
                            }
                        } else {
                            if (h > MAX_DIM) {
                                w = Math.round((w * MAX_DIM) / h);
                                h = MAX_DIM;
                            }
                        }
                        canvas.width = w;
                        canvas.height = h;
                        const ctx = canvas.getContext('2d');
                        ctx.fillStyle = '#ffffff';
                        ctx.fillRect(0, 0, w, h);
                        ctx.drawImage(img, 0, 0, w, h);
                        const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
                        const optimizedImg = new Image();
                        optimizedImg.onload = () => {
                            canvas.width = 0;
                            canvas.height = 0;
                            resolve(optimizedImg);
                        };
                        optimizedImg.onerror = () => resolve(img);
                        optimizedImg.src = dataUrl;
                        return;
                    }
                } catch (e) {
                    // Fallback to original image if canvas fails
                }
                resolve(img);
            };
            img.onerror = () => {
                resolve(null);
            };
        });
    };

    // Helper: Load Font
    const loadFont = async (url) => {
        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`Failed to load font: ${url}`);
            const blob = await res.blob();
            return new Promise((resolve) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(reader.result.split(',')[1]);
                reader.readAsDataURL(blob);
            });
        } catch (err) {
            console.error("Font load error:", err);
            return null;
        }
    };

    // --- PDF GENERATION CORE (Single Student) ---
    const createStudentPDF = async (student, fonts, logoImg) => {
        const { impactFont, bookmanFont, bookmanBoldFont } = fonts;
        const doc = new jsPDF('p', 'mm', 'a4');
        const pageWidth = 210;
        const pageHeight = 297;
        const margin = 10;
        const contentWidth = pageWidth - (margin * 2);

        // Register Fonts
        if (impactFont) {
            doc.addFileToVFS("unicode.impact.ttf", impactFont);
            doc.addFont("unicode.impact.ttf", "Impact", "normal");
        }
        if (bookmanFont) {
            doc.addFileToVFS("bookman-old-style.ttf", bookmanFont);
            doc.addFont("bookman-old-style.ttf", "Bookman", "normal");
        }
        if (bookmanBoldFont) {
            doc.addFileToVFS("BOOKOSB.TTF", bookmanBoldFont);
            doc.addFont("BOOKOSB.TTF", "Bookman", "bold");
        }

        // --- Helper: Draw Main Header ---
        const drawMainHeader = (doc) => {
            let y = 15;

            const part1 = "Sri Chaitanya";
            const part2 = " Educational Institutions";

            // Font Prep for Measurements
            doc.setFontSize(26);
            if (impactFont) doc.setFont("Impact", "normal");
            else doc.setFont("helvetica", "bold");
            const w1 = doc.getTextWidth(part1);

            if (bookmanFont) doc.setFont("Bookman", "normal");
            else doc.setFont("helvetica", "normal");
            const w2 = doc.getTextWidth(part2);

            // LOGO Logic
            let logoW = 0;
            const logoH = 12; // 12mm height for logo
            if (logoImg) {
                const asp = logoImg.width / logoImg.height;
                logoW = logoH * asp;
            }

            const gap = logoImg ? 4 : 0;
            const totalWidth = logoW + gap + w1 + w2;

            const startX = (pageWidth - totalWidth) / 2;
            let currentX = startX;

            // Draw Logo
            if (logoImg) {
                // Slightly adjust Y to center vertically with text (text baseline is at y, image is top-left)
                // Text size 26pt is roughly 9mm height. Logo is 12mm.
                // We draw logo slightly higher to align centers visually
                try {
                    doc.addImage(logoImg, 'PNG', currentX, y - 9, logoW, logoH);
                } catch (e) { }
                currentX += logoW + gap;
            }

            // Draw Part 1
            if (impactFont) doc.setFont("Impact", "normal");
            else doc.setFont("helvetica", "bold");
            doc.setTextColor(0, 112, 192);
            doc.text(part1, currentX, y);

            // Draw Part 2
            if (bookmanFont) doc.setFont("Bookman", "normal");
            else doc.setFont("helvetica", "normal");
            doc.setTextColor(0, 112, 192);
            doc.text(part2, currentX + w1, y);

            y += 8;

            if (bookmanBoldFont) doc.setFont("Bookman", "bold");
            else doc.setFont("helvetica", "bold");
            doc.setFontSize(11);
            doc.setTextColor(0, 0, 0);
            doc.text("Central Office, Bangalore", pageWidth / 2, y, { align: 'center' });

            return y + 8;
        };

        // --- Helper: Smart Wrap Text ---
        // Wraps text such that the first line starts at 'indent' and fills 'width - indent',
        // and subsequent lines start at 0 and fill 'width'.
        const getSmartWrappedLines = (doc, text, width, firstLineIndent) => {
            if (!text) return [];
            const words = text.split(' ');
            const lines = [];
            let currentLine = "";
            let isFirstLine = true;

            // Helper to get available width for current line
            const getAvailWidth = () => isFirstLine ? (width - firstLineIndent) : width;

            for (let i = 0; i < words.length; i++) {
                const word = words[i];
                const widthIfAdded = doc.getTextWidth(currentLine + (currentLine ? " " : "") + word);

                if (widthIfAdded <= getAvailWidth()) {
                    currentLine += (currentLine ? " " : "") + word;
                } else {
                    // Current line is full
                    // Check if the first line was empty (meaning the first word didn't even fit the indent space)
                    if (currentLine === "" && isFirstLine) {
                        // Push empty line placeholder to occupy the visual "Label" line
                        lines.push({ text: "", xOffset: firstLineIndent });
                        isFirstLine = false;
                        currentLine = word; // Start word on next line
                    } else {
                        // Regular wrap
                        if (currentLine) {
                            lines.push({ text: currentLine, xOffset: isFirstLine ? firstLineIndent : 0 });
                        }
                        isFirstLine = false;
                        currentLine = word;
                    }
                }
            }
            if (currentLine) {
                lines.push({ text: currentLine, xOffset: isFirstLine ? firstLineIndent : 0 });
            }

            return lines;
        };

        // --- START PAGE 1 ---
        const headerBottom = drawMainHeader(doc);
        let yPos = headerBottom + 1;

        // Student Info
        doc.setLineWidth(0.3);
        doc.setDrawColor(0);
        doc.setFillColor(255, 248, 220);
        doc.rect(margin, yPos, contentWidth, 8, 'FD');

        if (bookmanBoldFont) doc.setFont("Bookman", "bold");
        else doc.setFont("helvetica", "bold");
        doc.setFontSize(11);
        doc.setTextColor(0);

        const leftCenter = margin + (contentWidth / 4);
        doc.text(student.info.name || '', leftCenter, yPos + 5.5, { align: 'center' });

        const rightCenter = margin + (contentWidth * 0.75);
        doc.text(student.info.branch || '', rightCenter, yPos + 5.5, { align: 'center' });

        doc.line(pageWidth / 2, yPos, pageWidth / 2, yPos + 8);
        yPos += 8;

        // Iterate Tests
        for (const test of student.tests) {
            const filteredQs = getFilteredQuestions(test.questions);
            if (filteredQs.length === 0) continue;

            // Check space
            // Test Title Header
            if (yPos + 15 > pageHeight - margin) {
                doc.addPage();
                yPos = 15;
            }
            doc.setFontSize(14);
            doc.setTextColor(0);
            if (bookmanBoldFont) doc.setFont("Bookman", "bold");
            else doc.setFont("helvetica", "bold");
            const testTitle = test.meta.customHeading || `${test.meta.date}_${student.info.stream}_${test.meta.testName}_Error Analysis`;
            doc.text(testTitle, pageWidth / 2, yPos + 6, { align: 'center' });
            yPos += 12;

            // Score Table
            if (yPos + 20 > pageHeight - margin) {
                doc.addPage();
                yPos = 15;
            }
            const colDefs = [
                { name: "Test", w: 25, bg: [255, 255, 255] },
                { name: "Date", w: 25, bg: [255, 255, 255] },
                { name: "TOT", w: 14, bg: [255, 255, 204] },
                { name: "AIR", w: 14, bg: [255, 255, 255] },
                { name: "BOT", w: 14, bg: [253, 233, 217] },
                { name: "Rank", w: 14, bg: [253, 233, 217] },
                { name: "ZOO", w: 14, bg: [218, 238, 243] },
                { name: "Rank", w: 14, bg: [218, 238, 243] },
                { name: "PHY", w: 14, bg: [235, 241, 222] },
                { name: "Rank", w: 14, bg: [235, 241, 222] },
                { name: "CHEM", w: 14, bg: [242, 220, 219] },
                { name: "Rank", w: 14, bg: [242, 220, 219] }
            ];

            const values = [
                test.meta.testName, test.meta.date,
                test.meta.tot, test.meta.air,
                test.meta.bot, test.meta.b_rank,
                test.meta.zoo, test.meta.z_rank,
                test.meta.phy, test.meta.p_rank,
                test.meta.chem, test.meta.c_rank
            ];

            let currentX = margin;
            doc.setFontSize(9);
            doc.setTextColor(0, 0, 0);

            colDefs.forEach((col) => {
                doc.setFillColor(...col.bg);
                doc.rect(currentX, yPos, col.w, 6, 'FD');
                doc.text(col.name, currentX + (col.w / 2), yPos + 4, { align: 'center' });
                currentX += col.w;
            });
            yPos += 6;

            currentX = margin;
            doc.setFontSize(10);
            doc.setTextColor(128, 0, 0);

            colDefs.forEach((col, i) => {
                doc.setFillColor(...col.bg);
                doc.rect(currentX, yPos, col.w, 6, 'FD');
                doc.text(String(values[i] || '-'), currentX + (col.w / 2), yPos + 4, { align: 'center' });
                currentX += col.w;
            });
            yPos += 8;

            for (let i = 0; i < filteredQs.length; i++) {
                const q = filteredQs[i];
                const qImg = await loadImage(q.Q_URL);
                const sImg = await loadImage(q.S_URL);

                // Adjusted Widths - Merged Key/Perc, More space for Subs
                const wStat = 15; // W/U reduced
                const wQ = 11;    // Q No reduced
                const wDetails = 22; // Merged Key & Top%

                const remainingW = contentWidth - wStat - wQ - wDetails;
                const wTopic = remainingW / 2; // Equal split
                const wSub = remainingW / 2;

                const imgAreaW = contentWidth - wStat;
                const halfImgW = imgAreaW / 2;

                if (bookmanBoldFont) doc.setFont("Bookman", "bold");
                else doc.setFont("helvetica", "bold");
                doc.setFontSize(9);

                // --- Calculate Heights with Smart Wrap ---
                const topicLabel = "Topic: ";
                const topicVal = q.Topic || '';
                const topicLabelW = doc.getTextWidth(topicLabel);
                const topicLines = getSmartWrappedLines(doc, topicVal, wTopic - 2, topicLabelW);

                const subLabel = "Sub Topic: ";
                const subVal = q.Sub_Topic || '';
                const subLabelW = doc.getTextWidth(subLabel);
                const subLines = getSmartWrappedLines(doc, subVal, wSub - 2, subLabelW);

                // Key and Perc Calcs
                const keyLabel = "Key: ";
                const keyVal = q.Key_Value || '';
                const percLabel = "Top%: ";
                const percRaw = q.National_Wide_Error;
                let percVal = "";
                if (percRaw !== undefined && percRaw !== null && percRaw !== '') {
                    const num = parseFloat(percRaw);
                    if (!isNaN(num)) {
                        // If it contains '%' OR it's a high number > 1, treat as already being a percentage
                        const isAlreadyPercent = String(percRaw).includes('%') || num > 1.0;
                        percVal = isAlreadyPercent ? Math.round(num) + "%" : Math.round(num * 100) + "%";
                    }
                }

                // Details Height: Stacked 2 lines minimum
                const detailsLines = 2; // Key line + % line

                const maxHeaderLines = Math.max(2, topicLines.length, subLines.length);
                const lineHeight = 4;
                const headerH = Math.max(9, (maxHeaderLines * lineHeight) + 3);

                const imgTargetW = 85;
                let qH = 0; if (qImg) qH = (qImg.height / qImg.width) * imgTargetW;
                let sH = 0; if (sImg) sH = (sImg.height / sImg.width) * imgTargetW;
                let maxContentH = Math.max(qH, sH, 20);
                let blockH = headerH + maxContentH + 2;

                // --- Intelligent Page Break & Image Sizing ---
                const spacing = (i > 0) ? 2 : 0;

                if (yPos + spacing + blockH > pageHeight - margin) {
                    // Check size of the remaining gap. If huge, try to squeeze instead of break.
                    const remainingSpace = (pageHeight - margin) - (yPos + spacing);
                    const LARGE_GAP_THRESHOLD = 60; // 60mm

                    let fitted = false;

                    if (remainingSpace > LARGE_GAP_THRESHOLD) {
                        const availImgH = remainingSpace - headerH - 2;
                        const scale = availImgH / maxContentH;

                        // Only squeeze if we have decent space (>35mm) and don't shrink too aggressively (>60% of original)
                        if (availImgH > 35 && scale > 0.6) {
                            if (qH > availImgH) qH = availImgH;
                            if (sH > availImgH) sH = availImgH;

                            maxContentH = Math.max(qH, sH, 20);
                            blockH = headerH + maxContentH + 2;
                            fitted = true;
                        }
                    }

                    if (fitted) {
                        yPos += spacing;
                    } else {
                        doc.addPage();
                        yPos = 15;
                    }
                } else {
                    yPos += spacing;
                }

                doc.setFillColor(128, 0, 0);
                doc.rect(margin, yPos, contentWidth, headerH, 'F');
                doc.setTextColor(255);

                let cx = margin;
                const ty = yPos + 4.5;

                // W/U
                doc.text(String(q.W_U || ''), cx + (wStat / 2), ty, { align: 'center' });
                doc.setDrawColor(255);
                doc.line(cx + wStat, yPos, cx + wStat, yPos + headerH);
                cx += wStat;

                // Q No
                doc.text(String(q.Q_No), cx + (wQ / 2), ty, { align: 'center' });
                doc.line(cx + wQ, yPos, cx + wQ, yPos + headerH);
                cx += wQ;

                // Topic Renderer
                doc.setTextColor(255, 255, 0); // Yellow
                doc.text(topicLabel, cx + 1, ty);
                doc.setTextColor(255, 255, 255); // White
                topicLines.forEach((line, idx) => {
                    const ly = ty + (idx * lineHeight);
                    doc.text(line.text, cx + 1 + line.xOffset, ly);
                });
                doc.setDrawColor(255);
                doc.line(cx + wTopic, yPos, cx + wTopic, yPos + headerH);
                cx += wTopic;

                // Sub Topic Renderer
                doc.setTextColor(255, 255, 0); // Yellow
                doc.text(subLabel, cx + 1, ty);
                doc.setTextColor(255, 255, 255); // White
                subLines.forEach((line, idx) => {
                    const ly = ty + (idx * lineHeight);
                    doc.text(line.text, cx + 1 + line.xOffset, ly);
                });
                doc.setDrawColor(255);
                doc.line(cx + wSub, yPos, cx + wSub, yPos + headerH);
                cx += wSub;

                // Details Column (Key + Top%)
                // Line 1: Key
                doc.setTextColor(255, 255, 0); // Yellow
                doc.text(keyLabel, cx + 2, ty);
                doc.setTextColor(255, 255, 255); // White
                doc.text(keyVal, cx + 2 + doc.getTextWidth(keyLabel), ty);

                // Line 2: Top%
                const ty2 = ty + lineHeight;
                doc.setTextColor(255, 255, 0); // Yellow
                doc.text(percLabel, cx + 2, ty2);
                doc.setTextColor(255, 255, 255); // White
                doc.text(percVal, cx + 2 + doc.getTextWidth(percLabel), ty2);

                doc.setDrawColor(0);
                doc.rect(margin, yPos, contentWidth, blockH);

                doc.setFillColor(79, 129, 189);
                doc.rect(margin, yPos + headerH, wStat, blockH - headerH, 'F');

                doc.setTextColor(255);
                const subTxt = String(q.Subject || '');
                let fs = 9; doc.setFontSize(fs);
                const maxSW = wStat - 2;
                while (doc.getTextWidth(subTxt) > maxSW && fs > 4) {
                    fs -= 0.5; doc.setFontSize(fs);
                }
                const scy = yPos + headerH + ((blockH - headerH) / 2);
                doc.text(subTxt, margin + (wStat / 2), scy + (fs / 3), { align: 'center' });

                const ibx = margin + wStat;
                const iby = yPos + headerH;
                doc.setDrawColor(0);
                doc.line(ibx + halfImgW, iby, ibx + halfImgW, yPos + blockH);

                const drwImg = (img, x, y, h) => {
                    if (!img) return;
                    const asp = img.width / img.height;
                    let w = h * asp;
                    const offX = (halfImgW - w) / 2;
                    try {
                        doc.addImage(img, 'JPEG', x + offX, y + 1, w, h, undefined, 'FAST');
                    } catch (e) {
                        try { doc.addImage(img, 'PNG', x + offX, y + 1, w, h); } catch (e2) { }
                    }
                };

                if (qImg) drwImg(qImg, ibx, iby, qH);
                else {
                    doc.setTextColor(150); doc.setFontSize(8);
                    doc.text("No Q Image", ibx + 5, iby + 5);
                }

                if (sImg) drwImg(sImg, ibx + halfImgW, iby, sH);

                yPos += blockH;
            }
        }

        const totalPages = doc.internal.getNumberOfPages();
        doc.setFontSize(9);
        doc.setTextColor(0);
        if (bookmanFont) doc.setFont("Bookman", "normal");

        for (let p = 1; p <= totalPages; p++) {
            doc.setPage(p);
            doc.text(`Page ${p} of ${totalPages}`, pageWidth / 2, pageHeight - 5, { align: 'center' });
        }

        return doc;
    };

    const displayedStudents = React.useMemo(() => {
        if (!reportData || reportData.length === 0) return [];
        let topSliced = reportData;
        if (topLimitFilter.value !== 'ALL') {
            const limitNum = Number(topLimitFilter.value);
            if (!isNaN(limitNum) && limitNum > 0) {
                topSliced = reportData.slice(0, limitNum);
            }
        }
        return topSliced.filter(student =>
            student.tests.some(test => getFilteredQuestions(test.questions).length > 0)
        );
    }, [reportData, topLimitFilter, subjectFilter, topicFilter, subTopicFilter, questionTypeFilter, statementFilter]);

    const generatePDF = async (limitCount = null) => {
        if (reportData.length === 0) return;
        setGeneratingPdf(true);
        setPdfProgress('Loading Resources...');

        // Determine target students: if limitCount passed, slice; otherwise use displayedStudents
        const actualLimit = typeof limitCount === 'number' ? limitCount : null;
        const targetStudents = actualLimit
            ? reportData.slice(0, actualLimit).filter(student =>
                student.tests.some(test => getFilteredQuestions(test.questions).length > 0)
            )
            : displayedStudents;

        try {
            const [impactFont, bookmanFont, bookmanBoldFont] = await Promise.all([
                loadFont('/fonts/unicode.impact.ttf'),
                loadFont('/fonts/bookman-old-style.ttf'),
                loadFont('/fonts/BOOKOSB.TTF')
            ]);
            const logoImg = await loadImage('/logo.png');

            const fonts = { impactFont, bookmanFont, bookmanBoldFont };

            if (targetStudents.length === 1) {
                const doc = await createStudentPDF(targetStudents[0], fonts, logoImg);
                doc.save(`${targetStudents[0].info.name}_${targetStudents[0].info.branch}.pdf`);
                logActivity(userData, 'Downloaded Error PDF', { student: targetStudents[0].info.name });
            } else if (targetStudents.length > 0) {
                const zip = new JSZip();

                for (let i = 0; i < targetStudents.length; i++) {
                    const student = targetStudents[i];
                    setPdfProgress(`Generating PDF for ${student.info.name} (${i + 1}/${targetStudents.length})...`);
                    const doc = await createStudentPDF(student, fonts, logoImg);
                    const blob = doc.output('blob');
                    zip.file(`${student.info.name}_${student.info.branch}.pdf`, blob);
                    // Yield control to UI thread so garbage collection can run and prevent memory overflow
                    await new Promise(r => setTimeout(r, 10));
                }

                setPdfProgress('Creating ZIP package...');
                const zipContent = await zip.generateAsync({
                    type: 'blob',
                    compression: 'STORE',
                    streamFiles: true
                }, (metadata) => {
                    if (metadata.percent) {
                        setPdfProgress(`Compressing: ${Math.round(metadata.percent)}%`);
                    }
                });
                const zipLimit = actualLimit ? `Top_${actualLimit}` : (topLimitFilter.value !== 'ALL' ? `Top_${topLimitFilter.value}` : 'All');
                const zipName = `Error_Reports_${zipLimit}_${subjectFilter.value}.zip`;
                saveAs(zipContent, zipName);
                logActivity(userData, 'Downloaded Bulk Error Reports', { count: targetStudents.length, subject: subjectFilter.label });
            } else {
                alert("No students found to download.");
            }

        } catch (err) {
            console.error("PDF/ZIP Error", err);
            alert("Error: " + err.message);
        } finally {
            setGeneratingPdf(false);
            setPdfProgress('');
        }
    };

    const createStudentExcel = async (student, templateBuffer) => {
        const workbook = new ExcelJS.Workbook();
        
        if (templateBuffer) {
            await workbook.xlsx.load(templateBuffer);
        } else {
            const ws = workbook.addWorksheet('Error Report');
            ws.views = [{ showGridLines: true }];
        }

        const templateSheet = workbook.getWorksheet(1) || workbook.worksheets[0];
        const worksheet = workbook.addWorksheet('Error Report New');
        worksheet.views = [{ showGridLines: true }];

        const thinBorder = {
            top: { style: 'thin', color: { argb: 'FF000000' } },
            left: { style: 'thin', color: { argb: 'FF000000' } },
            bottom: { style: 'thin', color: { argb: 'FF000000' } },
            right: { style: 'thin', color: { argb: 'FF000000' } }
        };

        const centerAlign = { horizontal: 'center', vertical: 'middle' };
        const leftAlign = { horizontal: 'left', vertical: 'middle' };

        // Copy column dimensions and append columns for Question Type & Statement (before Top%)
        const baseCols = templateSheet.columns.map(col => ({
            key: col.key,
            width: col.width
        }));
        const topPercColWidth = baseCols[9]?.width || 12;
        if (baseCols.length >= 10) {
            baseCols[9] = { width: 18 }; // Question Type
            baseCols[10] = { width: 24 }; // Statement
            baseCols[11] = { width: topPercColWidth }; // Top%
        }
        worksheet.columns = baseCols;

        // Copy rows 1 to 5 across all 12 columns
        for (let r = 1; r <= 5; r++) {
            const srcRow = templateSheet.getRow(r);
            const destRow = worksheet.getRow(r);
            destRow.height = srcRow.height;

            srcRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
                const destCell = destRow.getCell(colNumber);
                destCell.value = cell.value;
                destCell.style = cell.style;
            });

            const tailStyle = srcRow.getCell(10)?.style;
            if (tailStyle) {
                [11, 12].forEach(extraCol => {
                    const extraCell = destRow.getCell(extraCol);
                    extraCell.style = tailStyle;
                });
            }
        }

        // Copy merges for rows 1 to 5 (extending trailing J merges to L)
        if (templateSheet.model && templateSheet.model.merges) {
            templateSheet.model.merges.forEach(merge => {
                const match = merge.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
                if (match) {
                    const r1 = parseInt(match[2]);
                    const r2 = parseInt(match[4]);
                    if (r1 <= 5 && r2 <= 5) {
                        const endCol = match[3] === 'J' ? 'L' : match[3];
                        worksheet.mergeCells(`${match[1]}${r1}:${endCol}${r2}`);
                    }
                }
            });
        }

        // Copy images
        templateSheet.getImages().forEach(img => {
            worksheet.addImage(img.imageId, img.range);
        });

        // Write student details on row 4
        const nameCell = worksheet.getCell('A4');
        nameCell.value = `STUDENT NAME: ${student.info.name || ''}`;

        const branchCell = worksheet.getCell('F4');
        branchCell.value = `BRANCH: ${student.info.branch || ''}`;

        // Write headers on row 5
        const headers = [
            'S.No', 'Test type', 'Date', 'Test Name', 'Q.No', 'W/U', 'Subject', 'Topic', 'Sub Topic', 'Question Type', 'Statement', 'Top%'
        ];
        headers.forEach((h, index) => {
            const cell = worksheet.getCell(5, index + 1);
            cell.value = h;
        });

        let sNo = 1;
        let r = 6; // Data starts at Row 6

        const formatTopPerc = (raw) => {
            if (raw === undefined || raw === null || raw === '') return '';
            const num = parseFloat(raw);
            if (isNaN(num)) return String(raw);
            const isAlreadyPercent = String(raw).includes('%') || num > 1.0;
            return isAlreadyPercent ? Math.round(num) + '%' : Math.round(num * 100) + '%';
        };

        const formatDateStr = (d) => {
            if (!d) return '';
            const clean = String(d).replace(/-/g, '/');
            const parts = clean.split('/');
            if (parts.length !== 3) return clean;
            
            let [day, month, year] = parts;
            day = day.trim().padStart(2, '0');
            month = month.trim().padStart(2, '0');
            year = year.trim();
            if (year.length === 2) {
                year = '20' + year;
            }
            return `${day}/${month}/${year}`;
        };

        student.tests.forEach(test => {
            const renderQs = getFilteredQuestions(test.questions);
            renderQs.forEach(q => {
                const row = worksheet.getRow(r);
                row.height = 22;
                
                row.getCell(1).value = sNo++;
                row.getCell(2).value = q.Test_Type || '';
                row.getCell(3).value = formatDateStr(q.Exam_Date || test.meta.date || '');
                row.getCell(4).value = q.Test || '';
                row.getCell(5).value = q.Q_No || '';
                row.getCell(6).value = q.W_U || '';
                row.getCell(7).value = q.Subject || '';
                row.getCell(8).value = q.Topic || '';
                row.getCell(9).value = q.Sub_Topic || '';
                row.getCell(10).value = isValidMetaVal(q.Question_Type) ? q.Question_Type : '';
                row.getCell(11).value = isValidMetaVal(q.Statement) ? q.Statement : '';
                row.getCell(12).value = formatTopPerc(q.National_Wide_Error);

                row.eachCell((cell, colIdx) => {
                    cell.border = thinBorder;
                    cell.font = { name: 'Bookman Old Style', size: 10 };

                    if (colIdx === 8 || colIdx === 9 || colIdx === 11) {
                        cell.alignment = leftAlign;
                    } else {
                        cell.alignment = centerAlign;
                    }

                    if (colIdx === 7) {
                        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDAEEF3' } };
                        cell.font = { name: 'Bookman Old Style', size: 10, bold: true, color: { argb: 'FF000000' } };
                    }

                    if (colIdx === 6) {
                        const val = String(cell.value).toUpperCase();
                        if (val === 'W') {
                            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE2E2' } };
                            cell.font = { name: 'Bookman Old Style', size: 10, bold: true, color: { argb: 'FFB91C1C' } };
                        } else if (val === 'U') {
                            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0F2FE' } };
                            cell.font = { name: 'Bookman Old Style', size: 10, bold: true, color: { argb: 'FF1D4ED8' } };
                        }
                    }
                });
                r++;
            });
        });

        // Delete the original sheet
        workbook.removeWorksheet(templateSheet.name);
        // Rename the new sheet
        worksheet.name = 'Error Report';

        return workbook;
    };

    const generateExcel = async () => {
        if (reportData.length === 0) return;
        const targetStudents = displayedStudents;
        if (targetStudents.length === 0) return;
        setGeneratingExcel(true);
        setExcelProgress('Loading Resources...');

        try {
            let templateBuffer = null;
            try {
                const response = await fetch('/Error_Report_Template.xlsx');
                if (response.ok) {
                    templateBuffer = await response.arrayBuffer();
                }
            } catch (e) {
                console.error("Failed to load Excel template", e);
            }

            if (targetStudents.length === 1) {
                const student = targetStudents[0];
                setExcelProgress(`Generating Excel for ${student.info.name}...`);
                const workbook = await createStudentExcel(student, templateBuffer);
                const buffer = await workbook.xlsx.writeBuffer();
                const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
                saveAs(blob, `${student.info.name}_${student.info.branch}.xlsx`);
                logActivity(userData, 'Downloaded Error Excel', { student: student.info.name });
            } else {
                const zip = new JSZip();

                for (let i = 0; i < targetStudents.length; i++) {
                    const student = targetStudents[i];
                    setExcelProgress(`Generating Excel for ${student.info.name} (${i + 1}/${targetStudents.length})...`);
                    const workbook = await createStudentExcel(student, templateBuffer);
                    const buffer = await workbook.xlsx.writeBuffer();
                    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
                    zip.file(`${student.info.name}_${student.info.branch}.xlsx`, blob);
                }

                setExcelProgress('Compressing ZIP...');
                const zipContent = await zip.generateAsync({ type: 'blob' });
                const zipLimit = topLimitFilter.value !== 'ALL' ? `Top_${topLimitFilter.value}` : 'All';
                saveAs(zipContent, `Error_Excel_Reports_${zipLimit}_${subjectFilter.value}.zip`);
                logActivity(userData, 'Downloaded Bulk Error Excels', { count: targetStudents.length, subject: subjectFilter.label });
            }
        } catch (err) {
            console.error("Excel/ZIP Error", err);
            alert("Error generating Excel report: " + err.message);
        } finally {
            setGeneratingExcel(false);
            setExcelProgress('');
        }
    };

    const handleZoomIn = () => setZoom(prev => Math.min(prev + 0.1, 2));
    const handleZoomOut = () => setZoom(prev => Math.max(prev - 0.1, 0.5));
    const handleZoomReset = () => setZoom(1);

    return (
        <div style={{ padding: '20px', backgroundColor: '#808080', fontFamily: '"Bookman Old Style", "Times New Roman", serif', minHeight: '100vh', boxSizing: 'border-box', overflow: 'auto' }}>
            <div className="no-print" style={{ maxWidth: '100%', margin: '0 auto 20px auto', backgroundColor: 'white', padding: '15px', borderRadius: '5px', boxShadow: '0 2px 5px rgba(0,0,0,0.1)', fontFamily: 'Arial, sans-serif' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
                    {/* Row 1: Top Limit Quick Pill Buttons */}
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                        <span style={{ fontWeight: 'bold', fontSize: '14px', marginRight: '6px', color: '#333' }}>Top Students Filter:</span>
                        {topLimitOptions.map((opt) => {
                            const isActive = topLimitFilter.value === opt.value;
                            return (
                                <button
                                    key={opt.value}
                                    onClick={() => setTopLimitFilter(opt)}
                                    style={{
                                        padding: '5px 14px',
                                        borderRadius: '20px',
                                        border: isActive ? '1px solid #0056b3' : '1px solid #ced4da',
                                        backgroundColor: isActive ? '#0070c0' : '#f8f9fa',
                                        color: isActive ? '#ffffff' : '#333333',
                                        fontWeight: isActive ? 'bold' : '500',
                                        fontSize: '13px',
                                        cursor: 'pointer',
                                        transition: 'all 0.15s ease-in-out',
                                        boxShadow: isActive ? '0 2px 6px rgba(0,112,192,0.35)' : 'none'
                                    }}
                                >
                                    {opt.value === 'ALL' ? 'ALL' : `TOP ${opt.value}`}
                                </button>
                            );
                        })}
                    </div>

                    {/* Row 2: Selectors, Zoom, View Report & Download Buttons */}
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '15px', justifyContent: 'space-between' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '15px', flexWrap: 'wrap' }}>
                            <div style={{ display: 'flex', alignItems: 'center' }}>
                                <span style={{ marginRight: '8px', fontWeight: 'bold', fontSize: '14px' }}>Top Limit:</span>
                                <div style={{ width: '180px' }}>
                                    <Select options={topLimitOptions} value={topLimitFilter} onChange={setTopLimitFilter} />
                                </div>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center' }}>
                                <span style={{ marginRight: '8px', fontWeight: 'bold', fontSize: '14px' }}>Subject:</span>
                                <div style={{ width: '180px' }}>
                                    <Select options={subjectOptions} value={subjectFilter} onChange={setSubjectFilter} />
                                </div>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: '#f8f9fa', padding: '5px 10px', borderRadius: '4px', border: '1px solid #dee2e6' }}>
                                <span style={{ fontWeight: 'bold', fontSize: '13px', marginRight: '5px' }}>Zoom:</span>
                                <button onClick={handleZoomOut} style={{ padding: '2px 8px', cursor: 'pointer' }}>-</button>
                                <span style={{ minWidth: '45px', textAlign: 'center', fontWeight: 'bold' }}>{Math.round(zoom * 100)}%</span>
                                <button onClick={handleZoomIn} style={{ padding: '2px 8px', cursor: 'pointer' }}>+</button>
                                <button onClick={handleZoomReset} style={{ padding: '2px 8px', cursor: 'pointer', marginLeft: '5px', fontSize: '12px' }}>Reset</button>
                            </div>

                            <button
                                onClick={handleViewReport}
                                disabled={loading}
                                style={{
                                    backgroundColor: '#28a745',
                                    color: 'white',
                                    border: 'none',
                                    padding: '9px 20px',
                                    borderRadius: '4px',
                                    cursor: 'pointer',
                                    fontWeight: 'bold',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '5px'
                                }}
                            >
                                {loading ? 'Loading...' : 'View Report'}
                            </button>
                        </div>

                        {reportData.length > 0 && (
                            <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                                <button
                                    onClick={() => generatePDF()}
                                    disabled={generatingPdf || generatingExcel}
                                    style={{
                                        backgroundColor: '#0070c0',
                                        color: 'white',
                                        border: 'none',
                                        padding: '9px 18px',
                                        borderRadius: '4px',
                                        cursor: 'pointer',
                                        fontWeight: 'bold',
                                        boxShadow: '0 2px 4px rgba(0,112,192,0.25)'
                                    }}
                                >
                                    {generatingPdf ? pdfProgress || 'Generating...' : `⬇ Download ${displayedStudents.length > 1 ? `PDF (${displayedStudents.length} ZIP)` : 'PDF'}`}
                                </button>
                                <button
                                    onClick={generateExcel}
                                    disabled={generatingPdf || generatingExcel}
                                    style={{
                                        backgroundColor: '#107c41',
                                        color: 'white',
                                        border: 'none',
                                        padding: '9px 18px',
                                        borderRadius: '4px',
                                        cursor: 'pointer',
                                        fontWeight: 'bold',
                                        boxShadow: '0 2px 4px rgba(16,124,65,0.25)'
                                    }}
                                >
                                    {generatingExcel ? excelProgress || 'Generating...' : `⬇ Download ${displayedStudents.length > 1 ? `Excel (${displayedStudents.length} ZIP)` : 'Excel'}`}
                                </button>
                            </div>
                        )}
                    </div>

                    {/* Row 3: Question Metadata Filters (Topic, Sub Topic, Question Type, Statement) */}
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '12px', paddingTop: '10px', borderTop: '1px solid #f0f0f0' }}>
                        {[
                            { label: 'Topic', placeholder: 'All Topics', options: questionFilterOptions.topics, value: topicFilter, onChange: setTopicFilter, width: '240px' },
                            { label: 'Sub Topic', placeholder: 'All Sub Topics', options: questionFilterOptions.subTopics, value: subTopicFilter, onChange: setSubTopicFilter, width: '240px' },
                            { label: 'Question Type', placeholder: 'All Question Types', options: questionFilterOptions.questionTypes, value: questionTypeFilter, onChange: setQuestionTypeFilter, width: '210px' },
                            { label: 'Statement', placeholder: 'All Statements', options: questionFilterOptions.statements, value: statementFilter, onChange: setStatementFilter, width: '220px' }
                        ].map((cfg) => (
                            <div key={cfg.label} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ fontWeight: 'bold', fontSize: '13px', color: '#333', whiteSpace: 'nowrap' }}>{cfg.label}:</span>
                                <div style={{ minWidth: cfg.width, maxWidth: '300px' }}>
                                    <Select
                                        isMulti
                                        isSearchable
                                        closeMenuOnSelect={false}
                                        options={cfg.options}
                                        value={cfg.value}
                                        onChange={(selected) => cfg.onChange(selected || [])}
                                        placeholder={cfg.placeholder}
                                        noOptionsMessage={() => reportData.length === 0 ? 'Click "View Report" or select a Test' : 'No options'}
                                        styles={{
                                            control: (base) => ({ ...base, minHeight: '36px', fontSize: '13px' }),
                                            menu: (base) => ({ ...base, zIndex: 50, fontSize: '13px' })
                                        }}
                                    />
                                </div>
                            </div>
                        ))}

                        {hasActiveQuestionFilters && (
                            <button
                                onClick={handleClearQuestionFilters}
                                style={{
                                    padding: '7px 14px',
                                    borderRadius: '4px',
                                    border: '1px solid #dc3545',
                                    backgroundColor: '#fff5f5',
                                    color: '#c92a2a',
                                    fontWeight: 'bold',
                                    fontSize: '12px',
                                    cursor: 'pointer'
                                }}
                            >
                                Clear Question Filters
                            </button>
                        )}
                    </div>
                </div>

                <div style={{ marginTop: '12px', paddingTop: '12px', borderTop: '1px solid #eee', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                    <span style={{ fontWeight: 'bold', color: '#333' }}>
                        {reportData.length > 0 
                            ? `${reportData.length} Student(s) Total | Displaying ${topLimitFilter.value !== 'ALL' ? `Top ${displayedStudents.length}` : `All ${displayedStudents.length}`} Student(s)`
                            : 'No report loaded. Select filters and click "View Report".'}
                    </span>
                    {reportData.length > 0 && (
                        <span style={{ fontSize: '12px', color: '#666' }}>
                            Sorted by: Highest Average Score across filtered tests & Best AIR
                        </span>
                    )}
                </div>
            </div>

            <LoadingTimer isLoading={loading} />

            {!loading && reportData.length > 0 && displayedStudents.length === 0 && (
                <div style={{ textAlign: 'center', margin: '20px auto', maxWidth: '700px', padding: '20px', backgroundColor: '#fff', borderRadius: '6px', boxShadow: '0 2px 6px rgba(0,0,0,0.12)', fontFamily: 'Arial, sans-serif', color: '#333' }}>
                    <strong>No questions match the selected Subject / Topic / Sub Topic / Question Type / Statement filters.</strong>
                </div>
            )}

            {!loading && displayedStudents.map((student, sIdx) => {

                // Filter questions for rendering

                return (
                    <div key={sIdx} style={{
                        width: '98%',
                        minHeight: '297mm',
                        margin: '0 auto 40px auto',
                        backgroundColor: 'white',
                        padding: '10mm',
                        boxShadow: '0 4px 10px rgba(0,0,0,0.2)',
                        boxSizing: 'border-box',
                        transform: `scale(${zoom})`,
                        transformOrigin: 'top center',
                        marginBottom: `${(zoom - 1) * 287 + 20}mm` // Correctly pushes next page down; 210mm width, 297mm height base
                    }}>

                        {/* Header */}
                        <div style={{ textAlign: 'center', marginBottom: '15px' }}>
                            <div style={{ color: '#0070c0', marginBottom: '5px', display: 'flex', justifyContent: 'center', alignItems: 'flex-end' }}>
                                <span style={{ fontFamily: 'Impact, sans-serif', fontSize: '26px' }}>Sri Chaitanya</span>
                                <span style={{ fontFamily: '"Bookman Old Style", serif', fontSize: '26px', marginLeft: '5px' }}> Educational Institutions</span>
                            </div>
                            <div style={{ fontSize: '11px', fontWeight: 'bold', textTransform: 'uppercase', marginTop: '4px', fontFamily: '"Bookman Old Style", serif' }}>
                                A.P, TELANGANA, KARNATAKA, TAMILNADU, MAHARASHTRA, DELHI, RANCHI
                            </div>
                            <div style={{ fontFamily: '"Bookman Old Style", serif', fontStyle: 'italic', fontSize: '18px', margin: '2px 0' }}>
                                A right Choice for the Real Aspirant
                            </div>
                            <div style={{ fontSize: '14px', fontWeight: 'bold', textTransform: 'uppercase', marginTop: '2px', fontFamily: '"Bookman Old Style", serif' }}>
                                Central Office, Bangalore
                            </div>
                        </div>

                        {/* STUDENT INFO HEADER -- Updated to Bookman font */}
                        <div style={{ width: '100%', border: '1px solid black', display: 'flex', backgroundColor: '#fff8dc', marginBottom: '20px', fontSize: '12px', fontWeight: 'bold', fontFamily: '"Bookman Old Style", serif' }}>
                            <div style={{ flex: 1, padding: '8px', textAlign: 'center', textTransform: 'uppercase', borderRight: '1px solid black' }}>
                                {student.info.name}
                            </div>
                            <div style={{ flex: 1, padding: '8px', textAlign: 'center', textTransform: 'uppercase' }}>
                                {student.info.branch}
                            </div>
                        </div>

                        {student.tests.map((test, tIdx) => {
                            const renderQs = getFilteredQuestions(test.questions);
                            if (renderQs.length === 0) return null; // Skip test if no qs match subject

                            return (
                                <div key={tIdx} style={{ marginBottom: '30px' }}>
                                    <h2 style={{ textAlign: 'center', color: '#000', fontSize: '18px', fontWeight: 'bold', marginBottom: '15px' }}>
                                        {test.meta.customHeading || `${test.meta.date}_${student.info.stream}_${test.meta.testName}_Error Analysis`}
                                    </h2>
                                    {/* Score Table */}
                                    <div style={{ overflowX: 'auto' }}>
                                        <table style={{ width: '100%', borderCollapse: 'collapse', border: '1px solid black', marginBottom: '15px', fontSize: '12px', textAlign: 'center', fontWeight: 'bold' }}>
                                            <colgroup>
                                                <col style={{ width: '13.15%' }} />
                                                <col style={{ width: '13.15%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                                <col style={{ width: '7.36%' }} />
                                            </colgroup>
                                            <thead>
                                                <tr style={{ height: '24px' }}>
                                                    <td style={{ border: '1px solid black', backgroundColor: 'white' }}>Test</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: 'white' }}>Date</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#ffffcc' }}>TOT</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: 'white' }}>AIR</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#fde9d9' }}>BOT</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#fde9d9' }}>Rank</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#daeef3' }}>ZOO</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#daeef3' }}>Rank</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#ebf1de' }}>PHY</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#ebf1de' }}>Rank</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#f2dcdb' }}>CHEM</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#f2dcdb' }}>Rank</td>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                <tr style={{ color: '#800000', height: '24px' }}>
                                                    <td style={{ border: '1px solid black', backgroundColor: 'white' }}>{test.meta.testName}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: 'white' }}>{test.meta.date}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#ffffcc' }}>{test.meta.tot}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: 'white' }}>{test.meta.air}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#fde9d9' }}>{test.meta.bot}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#fde9d9' }}>{test.meta.b_rank}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#daeef3' }}>{test.meta.zoo}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#daeef3' }}>{test.meta.z_rank}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#ebf1de' }}>{test.meta.phy}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#ebf1de' }}>{test.meta.p_rank}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#f2dcdb' }}>{test.meta.chem}</td>
                                                    <td style={{ border: '1px solid black', backgroundColor: '#f2dcdb' }}>{test.meta.c_rank}</td>
                                                </tr>
                                            </tbody>
                                        </table>
                                    </div>

                                    {/* Questions */}
                                    {renderQs.map((q, qIdx) => (
                                        <table key={qIdx} style={{ width: '100%', borderCollapse: 'collapse', border: '1px solid black', marginBottom: '10px', backgroundColor: 'white' }}>
                                            <colgroup>
                                                <col style={{ width: '7.8%' }} />
                                                <col style={{ width: '5.7%' }} />
                                                <col style={{ width: '37.5%' }} />
                                                <col style={{ width: '37.5%' }} />
                                                <col style={{ width: '11.5%' }} />
                                            </colgroup>
                                            <thead>
                                                <tr style={{ backgroundColor: '#800000', color: 'white', fontSize: '13px', fontWeight: 'bold' }}>
                                                    <td style={{ border: '1px solid black', borderRight: '1px solid white', textAlign: 'center', height: '28px' }}>{q.W_U}</td>
                                                    <td style={{ border: '1px solid black', borderRight: '1px solid white', textAlign: 'center' }}>{q.Q_No}</td>

                                                    <td style={{ border: '1px solid black', borderRight: '1px solid white', padding: '4px', verticalAlign: 'top', wordWrap: 'break-word' }}>
                                                        <span style={{ color: '#FFFF00' }}>Topic: </span>
                                                        <span style={{ color: 'white', marginLeft: '5px' }}>{q.Topic}</span>
                                                    </td>
                                                    <td style={{ border: '1px solid black', borderRight: '1px solid white', padding: '4px', verticalAlign: 'top', wordWrap: 'break-word' }}>
                                                        <span style={{ color: '#FFFF00' }}>Sub Topic: </span>
                                                        <span style={{ color: 'white', marginLeft: '5px' }}>{q.Sub_Topic}</span>
                                                    </td>

                                                    <td style={{ border: '1px solid black', textAlign: 'left', padding: '2px 4px', verticalAlign: 'top' }}>
                                                        <div>
                                                            <span style={{ color: '#FFFF00' }}>Key: </span>
                                                            <span style={{ color: 'white', marginLeft: '5px' }}>{q.Key_Value}</span>
                                                        </div>
                                                        <div style={{ marginTop: '2px' }}>
                                                            <span style={{ color: '#FFFF00' }}>Top%: </span>
                                                            <span style={{ color: 'white', marginLeft: '5px' }}>
                                                                {(() => {
                                                                    const raw = q.National_Wide_Error;
                                                                    const num = parseFloat(raw);
                                                                    if (isNaN(num)) return '';
                                                                    const isAlreadyPercent = String(raw).includes('%') || num > 1.0;
                                                                    return isAlreadyPercent ? Math.round(num) + '%' : Math.round(num * 100) + '%';
                                                                })()}
                                                            </span>
                                                        </div>
                                                    </td>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                <tr>
                                                    <td style={{ backgroundColor: '#4F81BD', border: '1px solid black', verticalAlign: 'middle', textAlign: 'center', padding: '0 5px', color: 'white', fontWeight: 'bold', fontSize: '12px' }}>
                                                        {q.Subject}
                                                    </td>

                                                    <td colSpan="4" style={{ padding: 0, border: '1px solid black' }}>
                                                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                                            <tbody>
                                                                <tr>
                                                                    <td style={{ width: '50%', borderRight: '1px solid black', verticalAlign: 'top', padding: 0 }}>
                                                                        <div style={{ padding: '4px', fontSize: '10px', fontWeight: 'bold', color: '#666', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                                                            <span>Q.{q.Q_No}</span>
                                                                            {isValidMetaVal(q.Question_Type) && (
                                                                                <span style={{ backgroundColor: '#eef2ff', color: '#3730a3', border: '1px solid #c7d2fe', borderRadius: '3px', padding: '1px 5px', fontSize: '9px' }}>
                                                                                    {q.Question_Type}
                                                                                </span>
                                                                            )}
                                                                            {isValidMetaVal(q.Statement) && (
                                                                                <span style={{ backgroundColor: '#ecfdf5', color: '#065f46', border: '1px solid #a7f3d0', borderRadius: '3px', padding: '1px 5px', fontSize: '9px' }}>
                                                                                    {q.Statement}
                                                                                </span>
                                                                            )}
                                                                        </div>
                                                                        <div style={{ textAlign: 'center', paddingBottom: '10px' }}>
                                                                            {q.Q_URL ? (
                                                                                <img src={q.Q_URL} style={{ width: '100%', maxWidth: '450px', height: 'auto', display: 'block', margin: '0 auto' }} alt="Q" />
                                                                            ) : (
                                                                                <div style={{ padding: '20px', fontStyle: 'italic', color: '#ccc', fontSize: '12px' }}>No Image</div>
                                                                            )}
                                                                        </div>
                                                                    </td>

                                                                    <td style={{ width: '50%', verticalAlign: 'top', padding: 0 }}>
                                                                        <div style={{ padding: '4px', fontSize: '10px', fontWeight: 'bold', color: '#666' }}>Sol</div>
                                                                        <div style={{ textAlign: 'center', paddingBottom: '10px' }}>
                                                                            {q.S_URL ? (
                                                                                <img src={q.S_URL} style={{ maxWidth: '100%', height: 'auto', display: 'block', margin: '0 auto' }} alt="S" />
                                                                            ) : (
                                                                                <div style={{ padding: '20px', fontStyle: 'italic', color: '#ccc', fontSize: '12px' }}>No Solution</div>
                                                                            )}
                                                                        </div>
                                                                    </td>
                                                                </tr>
                                                            </tbody>
                                                        </table>
                                                    </td>
                                                </tr>
                                            </tbody>
                                        </table>
                                    ))}
                                </div>
                            );
                        })}
                    </div>
                );
            })}

            {!loading && displayedStudents.length > 50 && (
                <div style={{ textAlign: 'center', margin: '20px auto', maxWidth: '800px', padding: '15px', backgroundColor: '#fffbe6', border: '1px solid #ffe58f', borderRadius: '8px', color: '#856404' }}>
                    <strong>Showing {displayedStudents.length} students.</strong><br />
                    For best performance, you can select a smaller Top Limit (e.g., Top 5, Top 10, Top 18, Top 20) or download the PDF/Excel report.
                </div>
            )}
        </div>
    );
};

export default ErrorReport;
